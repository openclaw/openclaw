import Foundation

public enum ChatModelDisplayName {
    public static func name(
        _ reference: String,
        provider: String? = nil,
        choices: [OpenClawChatModelChoice]) -> String
    {
        let id = self.bareID(reference)
        let key = provider.map { reference.hasPrefix("\($0)/") ? reference : "\($0)/\(reference)" } ?? reference
        var hasExactRow = false
        var sameModel = Set<String>()
        var alternate = Set<String>()
        let suffix = "/" + id
        for choice in choices where choice.modelID == id || choice.modelID.hasSuffix(suffix) {
            let name = self.catalogName(choice.name, id: choice.modelID, provider: choice.provider)
            if choice.selectionID == key {
                if let name { return name }
                hasExactRow = true
                continue
            }
            guard let name else { continue }
            if choice.modelID == key || choice.selectionID == reference ||
                (choice.modelID == reference && (provider == nil || reference != id))
            {
                sameModel.insert(name)
            } else if reference == id, choice.modelID.split(separator: "/").count <= 2 {
                alternate.insert(name)
            }
        }
        let matches = hasExactRow || !sameModel.isEmpty ? sameModel : alternate
        if matches.count == 1, let name = matches.first { return name }
        return self.formattedID(reference)
    }

    public static func bareID(_ reference: String) -> String {
        reference.split(separator: "/").last.map(String.init) ?? reference
    }

    static func catalogName(_ name: String?, id: String, provider: String) -> String? {
        guard let name = name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty,
              name != id, name != self.bareID(id), name != "\(provider)/\(id)",
              name != "\(provider)/\(self.bareID(id))" else { return nil }
        return name
    }

    static func formattedID(_ reference: String) -> String {
        let id = self.bareID(reference)
        var parts = id.components(separatedBy: "-")
        guard parts.count >= 2, !parts.contains(where: { $0.isEmpty || ($0.count >= 4 && $0.allSatisfy(\.isNumber)) })
        else { return reference }
        switch parts[0] {
        case "claude" where parts.count >= 3 && ["opus", "sonnet", "haiku", "fable"].contains(parts[1]):
            guard parts[2].first?.isNumber == true else { return reference }
            if parts.count == 4, parts[2].allSatisfy(\.isNumber), parts[3].allSatisfy(\.isNumber) {
                let minor = parts.removeLast()
                parts[2] += "." + minor
            }
        case "gpt" where parts[1].first?.isNumber == true:
            parts.removeFirst()
            parts[0] = "GPT-" + parts[0]
        case "gemini" where parts[1].first?.isNumber == true:
            break
        default:
            return reference
        }
        return parts.map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
    }
}
