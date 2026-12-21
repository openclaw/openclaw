import OpenClawKit
import SwiftUI

enum ColorHexSupport {
    static func color(fromHex raw: String?) -> Color? {
        guard let hex = GatewayUserPreferences.normalizedAccentHex(raw),
              let value = Int(hex.dropFirst(), radix: 16)
        else { return nil }
        let r = Double((value >> 16) & 0xFF) / 255.0
        let g = Double((value >> 8) & 0xFF) / 255.0
        let b = Double(value & 0xFF) / 255.0
        return Color(red: r, green: g, blue: b)
    }

    static func gatewayUserAccentHex(configUI ui: [String: Any]?) -> String? {
        let prefs = ui?["prefs"] as? [String: Any]
        return GatewayUserPreferences.gatewayAccentHex(
            preference: prefs?["accent"] as? String,
            seamColor: ui?["seamColor"] as? String)
    }
}
