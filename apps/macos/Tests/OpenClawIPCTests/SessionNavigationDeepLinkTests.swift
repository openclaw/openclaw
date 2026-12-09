import Foundation
@testable import OpenClaw
import Testing

struct SessionNavigationDeepLinkTests {
    @Test func acceptsLiteralSessionKey() throws {
        let url = try #require(URL(string: "openclaw://session?sessionKey=agent%3Amain%3Adashboard%3Aexample"))
        #expect(SessionNavigationDeepLink(url: url)?.sessionKey == "agent:main:dashboard:example")
    }

    @Test(arguments: [
        "openclaw://session?sessionKey=main",
        "openclaw://session?sessionKey=agent:main:a&sessionKey=agent:main:b",
        "openclaw://session?sessionKey=agent:main:a&key=token",
        "openclaw://session?sessionKey=agent:main:a&gateway=other",
        "openclaw://session?sessionKey=agent:main:a&message=hello",
        "openclaw://session?sessionKey=agent:main:a%0A",
        "openclaw://session?sessionKey=agent:main:a:..",
        "openclaw://session?sessionKey=agent:main:a#fragment",
        "openclaw://session/path?sessionKey=agent:main:a",
        "https://session?sessionKey=agent:main:a",
    ])
    func rejectsOtherIntents(raw: String) throws {
        let url = try #require(URL(string: raw))
        #expect(SessionNavigationDeepLink(url: url) == nil)
    }
}
