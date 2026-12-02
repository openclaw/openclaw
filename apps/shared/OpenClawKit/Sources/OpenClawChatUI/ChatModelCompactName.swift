import Foundation

/// Compact model names for chips, controls and picker rows that already show who made the model.
///
/// Beside the OpenAI mark, "GPT-6.2 Astra" reads as "6.2 Astra"; beside Anthropic's, "Claude Opus 5.5"
/// reads as "Opus 5.5". Only the visible text changes: ids, selection, search and accessible names keep
/// the full name. The Control UI (ui/src/lib/model-compact-name.ts) and Android follow the same rule, and
/// all of them run the cases in Tests/OpenClawKitTests/Fixtures/model-compact-names.json.
public enum ChatModelCompactName {
    /// Makers whose own mark or labeled group stands for the family their model names start with. A router
    /// or host is never a key here, so its mark cannot drop the family of a model someone else made.
    private static let makerFamilies: [String: String] = [
        "anthropic": "claude",
        "google": "gemini",
        "openai": "gpt",
    ]

    /// Tier and release words. Without a model name next to them, a version and a tier name nothing.
    private static let genericWords: Set<String> = [
        "alpha", "base", "beta", "chat", "exp", "experimental", "fast", "fastest", "flash", "high", "highspeed",
        "instruct", "large", "latest", "lite", "low", "max", "medium", "micro", "mini", "nano", "plus", "preview",
        "pro", "reasoning", "small", "stable", "thinking", "tiny", "turbo", "ultra", "vision",
    ]

    /// The name without its family word when `maker` is the visible maker and the rest still names a model.
    /// `maker` is the provider whose mark or group heading sits beside the name; nil when none does.
    public static func name(_ name: String, modelID: String, maker: String?) -> String {
        // "Claude Opus 5.5 · anthropic": detail added to tell apart equal names stays as it is.
        var parts = name.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: " · ")
        parts[0] = self.compact(parts[0], modelID: modelID, maker: maker)
        return parts.joined(separator: " · ")
    }

    private static func compact(_ full: String, modelID: String, maker: String?) -> String {
        guard let maker,
              let family = self.makerFamilies[maker.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()]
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
        let namesModel = rest.split(whereSeparator: \.isWhitespace).contains { word in
            word.count >= 2 && word.allSatisfy(\.isLetter) && !self.genericWords.contains(word.lowercased())
        }
        return namesModel && !rest.isEmpty ? rest : full
    }

    /// Compact names for choices shown together. A compact name that would match a different full name on
    /// screen goes back to its full name; identical full names stay compact, and the provider detail beside
    /// them tells them apart.
    public static func names(_ items: [(name: String, modelID: String, maker: String?)]) -> [String] {
        let compact = items.map { self.name($0.name, modelID: $0.modelID, maker: $0.maker) }
        var fullNamesByLabel: [String: Set<String>] = [:]
        for (item, label) in zip(items, compact) {
            let full = item.name.trimmingCharacters(in: .whitespacesAndNewlines)
            for key in Set([label.lowercased(), full.lowercased()]) {
                fullNamesByLabel[key, default: []].insert(full.lowercased())
            }
        }
        return zip(items, compact).map { item, label in
            (fullNamesByLabel[label.lowercased()]?.count ?? 0) > 1
                ? item.name.trimmingCharacters(in: .whitespacesAndNewlines) : label
        }
    }

    /// Visible names for a picker's models, keyed by selection id, compared across every section the picker can
    /// show. `maker` names the provider whose mark or heading sits beside a model, if any.
    public static func pickerNames(
        _ sections: [ChatModelProviderSection],
        maker: (ChatModelProviderSection, OpenClawChatModelChoice) -> String?) -> [String: String]
    {
        let rows = sections.flatMap { section in section.models.map { (section, $0) } }
        let names = self.names(rows.map { section, model in
            (
                name: OpenClawChatViewModel.shortModelLabel(
                    name: model.name,
                    provider: model.provider,
                    modelID: model.modelID),
                modelID: model.modelID,
                maker: maker(section, model))
        })
        return Dictionary(zip(rows.map(\.1.selectionID), names), uniquingKeysWith: { first, _ in first })
    }

    private static func squash(_ value: String) -> String {
        String(String.UnicodeScalarView(value.lowercased().unicodeScalars.filter {
            CharacterSet.alphanumerics.contains($0)
        }))
    }
}
