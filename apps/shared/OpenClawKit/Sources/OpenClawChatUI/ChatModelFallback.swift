import Foundation

struct ChatModelFallback: Codable, Hashable, Sendable {
    enum Kind: String, Codable { case modelFallback = "model-fallback" }
    enum Phase: String, Codable { case restored }

    let kind: Kind
    let runId: String
    let phase: Phase?
    let fromModel: String
    let toModel: String
    let reason: String?

    var isValid: Bool {
        !self.runId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && self.runId.utf16.count <= 4096 &&
            (self.reason?.utf16.count ?? 0) <= 256 && self.fromModel != self.toModel &&
            [self.fromModel, self.toModel].allSatisfy { ref in
                ref.utf16.count <= 512 && ref.contains("/") &&
                    ref.split(separator: "/", omittingEmptySubsequences: false).allSatisfy {
                        !$0.isEmpty && !$0.contains(where: \.isWhitespace)
                    }
            }
    }

    func label(choices: [OpenClawChatModelChoice]) -> String {
        let from = self.fromModel.split(separator: "/")
        let to = self.toModel.split(separator: "/")
        let restored = self.phase == .restored
        let sameModel = from.dropFirst() == to.dropFirst() || from.dropFirst().elementsEqual(to) ||
            to.dropFirst().elementsEqual(from)
        if sameModel, let oldRoute = from.first, let newRoute = to.first, oldRoute != newRoute {
            let source = ChatModelPickerStore.providerDisplayName(String(oldRoute))
            let destination = ChatModelPickerStore.providerDisplayName(String(newRoute))
            let model = Self.modelName(to, choices: choices, includeMaker: false)
            return restored
                ? String(format: String(localized: "Back to %@ via %@"), model, destination)
                : String(format: String(localized: "Route: %@ → %@"), source, destination)
        }
        let needsMaker = from.last == to.last
        let source = Self.modelName(from, choices: choices, includeMaker: needsMaker)
        let destination = Self.modelName(to, choices: choices, includeMaker: needsMaker)
        if restored { return String(format: String(localized: "Back to %@"), destination) }
        let sameLabel = source == destination
        return String(
            format: String(localized: "Model: %@ → %@"),
            sameLabel ? self.fromModel : source,
            sameLabel ? self.toModel : destination)
    }

    private static func modelName(
        _ parts: [Substring],
        choices: [OpenClawChatModelChoice],
        includeMaker: Bool) -> String
    {
        let name = ChatModelDisplayName.name(
            parts.dropFirst().joined(separator: "/"), provider: parts.first.map(String.init), choices: choices)
        guard includeMaker, let maker = parts.dropLast().last else { return name }
        return ChatModelPickerStore.providerDisplayName(String(maker)) + " " + name
    }

    var reasonLabel: String? {
        switch self.reason {
        case "rate_limit": String(localized: "Rate limit reached")
        case "overloaded": String(localized: "Provider overloaded")
        case "timeout": String(localized: "Request timed out")
        case "billing": String(localized: "Billing issue")
        case "auth", "auth_permanent": String(localized: "Sign-in failed")
        case "server_error": String(localized: "Server error")
        case "route_unavailable": String(localized: "Route unavailable")
        case "model_not_found": String(localized: "Model not found")
        case "context_overflow": String(localized: "Context limit reached")
        case "session_expired": String(localized: "Session expired")
        case "empty_response": String(localized: "Empty response")
        case "tls_certificate": String(localized: "Certificate error")
        case "format": String(localized: "Format error")
        default: nil
        }
    }
}
