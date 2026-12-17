import Foundation

public enum GatewayUserPreferences {
    public enum ProfileAccent: Equatable, Sendable {
        case inherited
        case theme
        case color(String)
    }

    public static func normalizedAccentHex(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmedNonEmpty else { return nil }
        let hex = (trimmed.hasPrefix("#") ? String(trimmed.dropFirst()) : trimmed).lowercased()
        guard hex.count == 6, hex.allSatisfy({ $0.isASCII && $0.isHexDigit }) else { return nil }
        return "#\(hex)"
    }

    public static func gatewayAccentHex(preference: String?, seamColor: String?) -> String? {
        if preference == "theme" { return nil }
        return self.normalizedAccentHex(preference) ?? self.normalizedAccentHex(seamColor)
    }

    public static func decodeProfileAccent(_ data: Data) throws -> ProfileAccent {
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              json["status"] as? String == "ok"
        else { return .inherited }
        let entries = json["entries"] as? [String: Any]
        let raw = entries?["ui.accent"] as? String
        if raw == "theme" { return .theme }
        guard let hex = self.normalizedAccentHex(raw) else { return .inherited }
        return .color(hex)
    }

    public static func decodeProfileAccentHex(_ data: Data) throws -> String? {
        switch try self.decodeProfileAccent(data) {
        case let .color(hex): hex
        case .inherited, .theme: nil
        }
    }
}
