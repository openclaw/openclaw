import Foundation
import OpenClawChatUI
import OpenClawKit
import XCTest
@testable import OpenClaw

final class TranscriptSessionLinkTests: XCTestCase {
    func testChatAndDashboardLinksKeepTheirDestinationForTheSameSession() throws {
        for (path, destination) in [("chat", OpenClawChatSessionLink.Destination.chat), ("dashboard", .dashboard)] {
            for route in ["/\(path)/research/~key/planning", "/\(path)?session=agent%3Aresearch%3Aplanning"] {
                let link = try XCTUnwrap(OpenClawChatSessionLink.parse(XCTUnwrap(URL(string: route)), context: nil))
                XCTAssertEqual(link.reference, .key("agent:research:planning"))
                XCTAssertEqual(link.destination, destination)
            }
        }
    }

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

    func testCopiedLinksMatchTheControlUIAndCarryNoCredentials() throws {
        var config = try GatewayConnectConfig(
            url: XCTUnwrap(URL(string: "wss://user:pass@10.0.0.2:18789?token=secret")),
            stableID: "gateway",
            token: "secret",
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "ios",
                clientMode: "node",
                clientDisplayName: "Phone"),
            controlUiBasePath: "/ui")
        func copied(_ key: String, agentID: String? = nil, boardFace: String? = nil) -> String? {
            var session = OpenClawChatSessionEntry(key: key)
            session.agentId = agentID
            session.boardFace = boardFace
            return config.sessionLink(for: session, mainKey: "home")?.absoluteString
        }
        XCTAssertEqual(copied("agent:research:home"), "https://10.0.0.2:18789/ui/chat/research")

        config.controlUiLinkURL = URL(string: "https://public.example/ui?token=secret#private")
        for (key, path) in [
            ("agent:research:home", "chat/research"),
            ("agent:research:main", "chat/research/~key/main"),
            ("agent:research:launch-abcd1234", "chat/research/~key/launch-abcd1234"),
            ("agent:research:dashboard:v1.2 draft", "chat/research/dashboard/v1%2E2%20draft"),
        ] {
            XCTAssertEqual(copied(key), "https://public.example/ui/\(path)")
        }
        XCTAssertEqual(copied("global", agentID: "research"), "https://public.example/ui/chat/research")
        XCTAssertEqual(
            copied("agent:research:dashboard:plan", boardFace: "dashboard"),
            "https://public.example/ui/dashboard/research/dashboard/plan")
        XCTAssertNil(copied("global"))
        XCTAssertNil(copied("agent:research:dashboard:"))
    }
}
