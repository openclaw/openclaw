import Foundation

/// A downloadable language pack for on-device dictation, resolved for one language.
public struct DictationPack: Equatable, Identifiable, Sendable {
    public struct Asset: Decodable, Equatable, Sendable {
        let file: String
        let bytes: Int64
        let sha256: String
    }

    public let id: String
    /// The engine's own code for the language, such as "pt" or "zh-Hant".
    public let languageCode: String
    let model: Asset
    let voiceDetector: Asset
    let baseURL: URL

    public var downloadBytes: Int64 {
        self.model.bytes + self.voiceDetector.bytes
    }
}

struct DictationPackCatalog: Decodable {
    struct Language: Decodable {
        let pack: String
        let code: String
    }

    let modelBaseUrl: URL
    let vocabulary: String
    let voiceDetector: DictationPack.Asset
    let packs: [String: DictationPack.Asset]
    let languages: [String: Language]

    static let bundled: DictationPackCatalog? = Bundle.module
        .url(forResource: "dictation-packs", withExtension: "json")
        .flatMap { try? Data(contentsOf: $0) }
        .flatMap { try? JSONDecoder().decode(DictationPackCatalog.self, from: $0) }

    func pack(localeID: String) -> DictationPack? {
        let language = Locale.Language(identifier: localeID)
        guard let code = language.languageCode?.identifier else { return nil }
        let tags = [language.script?.identifier, language.region?.identifier].compactMap { $0.map { "\(code)-\($0)" } }
        guard let match = (tags + [code]).lazy.compactMap({ self.languages[$0] }).first else { return nil }
        return self.pack(id: match.pack, languageCode: match.code)
    }

    func pack(id: String, languageCode: String) -> DictationPack? {
        self.packs[id].map {
            DictationPack(
                id: id,
                languageCode: languageCode,
                model: $0,
                voiceDetector: self.voiceDetector,
                baseURL: self.modelBaseUrl)
        }
    }

    func languageNames(packID: String) -> String {
        let codes = Set(self.languages.filter { $0.value.pack == packID && !$0.key.contains("-") }.keys)
        return codes.compactMap { Locale.current.localizedString(forLanguageCode: $0) }
            .sorted { $0.localizedStandardCompare($1) == .orderedAscending }
            .formatted(.list(type: .and))
    }
}

/// The live words of one dictation, built from the engine's JSON events.
public struct DictationTranscript: Sendable {
    private struct Word: Decodable {
        let text: String
        let join: Bool?
    }

    private struct Event: Decodable {
        let type: String
        let words: [Word]?
        let open: [Word]?
        let tail: [Word]?
    }

    private var committed: [Word] = []
    private var open: [Word] = []

    public init() {}

    public mutating func apply(_ events: Data) throws {
        for event in try JSONDecoder().decode([Event].self, from: events) {
            switch event.type {
            case "commit":
                self.committed += event.words ?? []
                self.open = []
            case "partial":
                // The final pass can come back empty; words the person already saw stay.
                let words = (event.open ?? []) + (event.tail ?? [])
                if !words.isEmpty { self.open = words }
            default:
                break
            }
        }
    }

    public var text: String {
        (self.committed + self.open).reduce(into: "") { text, word in
            if !text.isEmpty, word.join != true { text += " " }
            text += word.text
        }
    }

    /// The engine marks a sentence cut off mid-thought with "..."; the person did not say it.
    public var finalText: String {
        let text = self.text
        return text.hasSuffix("...") ? String(text.dropLast(3)) : text
    }
}
