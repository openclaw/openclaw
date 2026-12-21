import Foundation
import OpenClawChatUI
import Testing
@testable import OpenClaw

struct GatewayAccentColorTests {
    @Test func `user accent wins over seam color`() {
        let ui: [String: Any] = [
            "prefs": ["accent": "#123456"],
            "seamColor": "#654321",
        ]
        #expect(ColorHexSupport.gatewayUserAccentHex(configUI: ui) == "#123456")
    }

    @MainActor
    @Test func `Gateway theme suppresses the seam color but allows a profile override`() throws {
        let name = "GatewayAccentColorTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let model = AppAppearanceModel(userDefaults: defaults)
        model.gatewayAccentHex = ColorHexSupport.gatewayUserAccentHex(configUI: [
            "prefs": ["accent": "theme"],
            "seamColor": "#654321",
        ])
        model.applyRemote([.family: "tide"], revisions: [:], protected: [])
        #expect(model.palette(dark: true).colors[.accent] == 0xFF5A_B6D8)
        model.applyRemote([.family: "tide", .accent: "#123456"], revisions: [:], protected: [])
        #expect(model.palette(dark: true).colors[.accent] == 0xFF12_3456)
    }

    @Test func `invalid accent falls back to seam color`() {
        let ui: [String: Any] = [
            "prefs": ["accent": "not-a-color"],
            "seamColor": "#654321",
        ]
        #expect(ColorHexSupport.gatewayUserAccentHex(configUI: ui) == "#654321")
    }

    @Test func `missing UI returns nil`() {
        #expect(ColorHexSupport.gatewayUserAccentHex(configUI: nil) == nil)
        #expect(ColorHexSupport.gatewayUserAccentHex(configUI: [:]) == nil)
    }
}
