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

    @Test func onlyConfiguredNavigationKeyAllowsUnattended() throws {
        let key = String(repeating: "a", count: 64)
        let other = String(repeating: "b", count: 64)
        let raw = "openclaw://session?sessionKey=agent:main:a"
        let url = try #require(URL(string: raw + "&navigationKey=" + key))
        let link = try #require(SessionNavigationDeepLink(url: url))
        #expect(link.allowsUnattended(configuredKey: key, agentKey: other))
        #expect(!link.allowsUnattended(configuredKey: key, agentKey: key))
        #expect(!link.allowsUnattended(configuredKey: other, agentKey: nil))
        #expect(!link.allowsUnattended(configuredKey: nil, agentKey: nil))
        let unkeyedURL = try #require(URL(string: raw))
        let unkeyed = try #require(SessionNavigationDeepLink(url: unkeyedURL))
        #expect(!unkeyed.allowsUnattended(configuredKey: key, agentKey: nil))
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
