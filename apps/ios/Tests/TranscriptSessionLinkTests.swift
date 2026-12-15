import Foundation
import OpenClawChatUI
import XCTest

final class TranscriptSessionLinkTests: XCTestCase {
    func testControlUISessionLinksStayWithinTheConnectedGateway() throws {
        let context = try OpenClawChatSourceContext(
            gatewayURL: XCTUnwrap(URL(string: "https://gateway.example:8448")),
            basePath: "/ui",
            publicOrigin: XCTUnwrap(URL(string: "https://public.example")))
        func parse(_ raw: String) throws -> OpenClawChatSessionLink.Reference? {
            try OpenClawChatSessionLink.parse(XCTUnwrap(URL(string: raw)), context: context)?.reference
        }
        XCTAssertEqual(try parse("/ui/chat/research"), .main)
        XCTAssertEqual(try parse("agent:research:dashboard:planning"), .key("agent:research:dashboard:planning"))
        XCTAssertEqual(
            try parse("https://gateway.example:8448/ui/chat/research/~key/dashboard/first%20pass"),
            .key("agent:research:dashboard:first pass"))
        XCTAssertEqual(
            try parse("https://public.example/ui/dashboard/research/dashboard/planning"),
            .key("agent:research:dashboard:planning"))
        XCTAssertEqual(
            try parse("/ui/chat/research/launch-abcd1234"),
            .short(key: "agent:research:launch-abcd1234", id: "abcd1234", slugHint: "launch"))
        XCTAssertEqual(try parse("/ui/chat/research/~key/launch-abcd1234"), .key("agent:research:launch-abcd1234"))
        XCTAssertEqual(try parse("/ui/chat?session=agent%3Aresearch%3Aplanning"), .key("agent:research:planning"))
        for outside in [
            "https://other.example/ui/chat/research",
            "https://gateway.example/ui/chat/research",
            "http://public.example/ui/chat/research",
            "//other.example/ui/chat/research",
            "/chat/research",
            "/ui/automations?job=review",
            "/ui/chat/research/~key",
            "/ui/chat//review",
        ] {
            XCTAssertNil(try parse(outside), outside)
        }
    }
}
