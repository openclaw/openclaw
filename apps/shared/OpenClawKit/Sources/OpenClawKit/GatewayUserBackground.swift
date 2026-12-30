import Foundation

/// Gateway profile background contract shared by native hosts: the
/// `ui.background` preference shape and the `users.background.get` result.
/// Mirrors `packages/gateway-protocol/src/schema/users-background.ts`; every
/// decode failure returns nil so hosts keep their default background.
public enum GatewayUserBackground {
    /// Profile preference key that changes when the background mutates.
    public static let preferenceKey = "ui.background"

    public enum Source: Equatable, Sendable {
        case none
        case theme
        case custom(assetId: String)
    }

    public enum Presentation: Equatable, Sendable {
        /// Artwork fades out toward the composer.
        case faded
        /// Artwork covers the full surface under one uniform scrim.
        case fullBleed
    }

    public struct Preference: Equatable, Sendable {
        public let source: Source
        public let presentation: Presentation?
        public let showOnNewSession: Bool
        public let showInSessions: Bool
        /// Normalized to 0–1 regardless of the stored value.
        public let visibility: Double

        public init(
            source: Source,
            presentation: Presentation?,
            showOnNewSession: Bool,
            showInSessions: Bool,
            visibility: Double)
        {
            self.source = source
            self.presentation = presentation
            self.showOnNewSession = showOnNewSession
            self.showInSessions = showInSessions
            self.visibility = Self.normalizedVisibility(visibility)
        }

        /// Whether this preference shows artwork on the given chat surface.
        public func showsOnSurface(isNewSession: Bool) -> Bool {
            isNewSession ? self.showOnNewSession : self.showInSessions
        }

        static func normalizedVisibility(_ raw: Double) -> Double {
            max(0, min(1, raw.isFinite ? raw : 0))
        }
    }

    /// One decoded `users.background.get` reply. The snapshot carries
    /// preference metadata only; image bytes come from the private Control UI
    /// image mount, never from this reply.
    public struct Snapshot: Equatable, Sendable {
        public let preference: Preference?

        /// A log-safe description: the source kind and placement only. A custom
        /// source's `assetId` is a private profile identifier and must never
        /// reach diagnostics.
        public var diagnosticSummary: String {
            guard let preference = self.preference else { return "source=unreadable" }
            let kind = switch preference.source {
            case .none: "none"
            case .theme: "theme"
            case .custom: "custom"
            }
            let presentation = preference.presentation.map { "\($0)" } ?? "default"
            return "source=\(kind) presentation=\(presentation)"
                + " newSession=\(preference.showOnNewSession) sessions=\(preference.showInSessions)"
        }
    }

    /// Decodes a `users.background.get` reply. `no_durable_identity`,
    /// `conflict`, and malformed payloads return nil — never a partial guess.
    public static func decodeSnapshot(_ data: Data) -> Snapshot? {
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              json["status"] as? String == "ok"
        else { return nil }
        let preference = (json["preference"] as? [String: Any]).flatMap(self.decodePreference)
        return Snapshot(preference: preference)
    }

    /// Decodes the `ui.background` preference object. Unknown shapes return nil
    /// so an unreadable preference cannot turn into artwork.
    public static func decodePreference(_ json: [String: Any]) -> Preference? {
        let sourceJSON = json["source"] as? [String: Any]
        let source: Source
        switch sourceJSON?["kind"] as? String {
        case "none":
            source = .none
        case "theme":
            source = .theme
        case "custom":
            guard let assetId = sourceJSON?["assetId"] as? String, Self.isValidAssetId(assetId)
            else { return nil }
            source = .custom(assetId: assetId)
        default:
            return nil
        }
        let presentation: Presentation? = switch json["presentation"] as? String {
        case "faded":
            .faded
        case "full-bleed":
            .fullBleed
        default:
            // Absent and unknown presentations both keep the host default.
            nil
        }
        guard let showOnNewSession = json["showOnNewSession"] as? Bool,
              let showInSessions = json["showInSessions"] as? Bool
        else { return nil }
        let visibilityRaw = (json["visibility"] as? NSNumber)?.doubleValue ?? 0.5
        return Preference(
            source: source,
            presentation: presentation,
            showOnNewSession: showOnNewSession,
            showInSessions: showInSessions,
            visibility: visibilityRaw)
    }

    /// Matches the protocol's `^[A-Za-z0-9_-]{1,128}$` asset-id pattern.
    static func isValidAssetId(_ value: String) -> Bool {
        guard (1...128).contains(value.count) else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 48 && scalar.value <= 57)
                || (scalar.value >= 65 && scalar.value <= 90)
                || (scalar.value >= 97 && scalar.value <= 122)
                || scalar == "_"
                || scalar == "-"
        }
    }
}
