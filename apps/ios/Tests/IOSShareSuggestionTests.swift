import Intents
import OpenClawKit
import XCTest
@testable import OpenClaw

final class IOSShareSuggestionTests: XCTestCase {
    func testShareExtensionAdvertisesMessagingIntent() throws {
        let activities = try XCTUnwrap(Bundle.main.object(forInfoDictionaryKey: "NSUserActivityTypes") as? [String])
        XCTAssertTrue(activities.contains("INSendMessageIntent"))
        let plugins = try XCTUnwrap(Bundle.main.builtInPlugInsURL)
        let extensionURL = try XCTUnwrap(FileManager.default.contentsOfDirectory(
            at: plugins,
            includingPropertiesForKeys: nil)
            .first { $0.lastPathComponent == "OpenClawShareExtension.appex" })
        let bundle = try XCTUnwrap(Bundle(url: extensionURL))
        let definition = try XCTUnwrap(bundle.infoDictionary?["NSExtension"] as? [String: Any])
        let attributes = try XCTUnwrap(definition["NSExtensionAttributes"] as? [String: Any])
        let rule = try XCTUnwrap(attributes["NSExtensionActivationRule"] as? [String: Any])
        XCTAssertEqual(rule["NSExtensionActivationSupportsFileWithMaxCount"] as? Int, 1)
        XCTAssertEqual(attributes["IntentsSupported"] as? [String], ["INSendMessageIntent"])
    }

    func testDonatedIntentResolvesOnlyItsGatewayAndConversation() throws {
        func config(_ gateway: String, _ key: String, access: Bool = false) -> ShareGatewayRelayConfig {
            ShareGatewayRelayConfig(
                gatewayURLString: "wss://example.invalid",
                gatewayStableID: gateway,
                token: nil,
                password: nil,
                sessionKey: "main",
                contact: .init(sessionKey: key, name: "Robin", avatar: nil),
                requiresForegroundSignIn: access)
        }
        let home = config("gateway-a", "agent:robin:home")
        let interaction = try XCTUnwrap(IOSShareSuggestion(home)).interaction()
        let intent = try XCTUnwrap(interaction.intent as? INSendMessageIntent)
        XCTAssertEqual(interaction.direction, .outgoing)
        XCTAssertEqual(intent.recipients?.first?.displayName, "Robin")
        XCTAssertNil(intent.content)
        XCTAssertEqual(IOSShareSuggestion(intent: intent, config: home)?.contact.sessionKey, "agent:robin:home")
        XCTAssertNil(IOSShareSuggestion(intent: intent, config: config("gateway-b", "agent:robin:home")))
        XCTAssertNil(IOSShareSuggestion(intent: intent, config: config("gateway-a", "agent:raven:home")))
        XCTAssertNil(IOSShareSuggestion(intent: intent, config: config("gateway-a", "agent:robin:home", access: true)))
        XCTAssertNil(IOSShareSuggestion(intent: intent, config: nil))
    }
}
