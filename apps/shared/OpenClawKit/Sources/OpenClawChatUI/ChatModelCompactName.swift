import Foundation

/// Compact model names for chips that show a provider mark. Picker rows keep full names.
///
/// Beside the OpenAI mark, "GPT-6.2 Astra" reads as "6.2 Astra"; beside Anthropic's, "Claude Opus 5.5"
/// reads as "Opus 5.5". Only the visible text changes: ids, selection, search and accessible names keep
/// the full name. The Control UI (ui/src/lib/model-compact-name.ts) follows the same rule, and both run
/// the cases in Tests/OpenClawKitTests/Fixtures/model-compact-names.json.
public enum ChatModelCompactName {
    /// Makers and the model family their names start with.
    private static let makerFamilies: [String: String] = [
        "anthropic": "claude",
        "google": "gemini",
        "openai": "gpt",
    ]

    /// The name without its family word when `maker` is the visible maker and more than a version remains.
    /// `maker` is the provider whose mark sits beside the name; nil when none does.
    public static func name(_ name: String, modelID: String, maker: String?) -> String {
        // "Claude Opus 5.5 · anthropic": detail added to tell apart equal names stays as it is.
        var parts = name.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: " · ")
        parts[0] = self.compact(parts[0], modelID: modelID, maker: maker)
        return parts.joined(separator: " · ")
    }

    private static func compact(_ full: String, modelID: String, maker: String?) -> String {
        // A router's id names the maker: "clawrouter/anthropic/claude-opus-5-5" is Anthropic's model.
        let segments = modelID.lowercased().split(separator: "/").map(String.init)
        guard let maker,
              let family = self.makerFamilies[maker.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()]
              ?? (segments.count >= 2 ? self.makerFamilies[segments[segments.count - 2]] : nil)
        else { return full }
        // "GPT-6.2 Astra" glues the version to the family; "GPT-OSS" is a different family.
        guard let match = full.range(
            of: "^\(family)(?:\\s+|-(?=\\d))",
            options: [.regularExpression, .caseInsensitive])
        else { return full }
        // Only a catalog name that spells its own id drops a word. A custom name stays as written.
        let spelled = self.squash(full)
        let id = self.squash(modelID.split(separator: "/").last.map(String.init) ?? modelID)
        let snapshot = id.hasPrefix(spelled) ? String(id.dropFirst(spelled.count)) : ""
        guard id == spelled || (snapshot.count >= 6 && snapshot.allSatisfy(\.isNumber)) else { return full }
        let rest = full[match.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
        // "GPT-5.5" would leave a bare version; "5.4 Pro" still names a model beside the mark.
        let namesModel = rest.split(whereSeparator: \.isWhitespace).contains { word in
            word.count >= 2 && word.allSatisfy(\.isLetter)
        }
        return namesModel ? rest : full
    }

    private static func squash(_ value: String) -> String {
        String(String.UnicodeScalarView(value.lowercased().unicodeScalars.filter {
            CharacterSet.alphanumerics.contains($0)
        }))
    }
}
