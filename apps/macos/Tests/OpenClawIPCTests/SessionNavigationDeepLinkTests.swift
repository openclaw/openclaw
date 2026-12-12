import Foundation
@testable import OpenClaw
import Testing

struct SessionNavigationDeepLinkTests {
    @Test func acceptsLiteralSessionKey() throws {
        let url = try #require(URL(string: "openclaw://session?sessionKey=agent%3Amain%3Adashboard%3Aexample"))
        #expect(SessionNavigationDeepLink(url: url)?.sessionKey == "agent:main:dashboard:example")
    }

    @Test(arguments: [
        ("agent:main:whatsapp:direct:%2B15555550123", "agent:main:whatsapp:direct:+15555550123"),
        ("agent:main:matrix:direct:@alex:example.test", "agent:main:matrix:direct:@alex:example.test"),
    ])
    func preservesCanonicalChannelSessionKey(encoded: String, expected: String) throws {
        let url = try #require(URL(string: "openclaw://session?sessionKey=" + encoded))
        #expect(SessionNavigationDeepLink(url: url)?.sessionKey == expected)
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
