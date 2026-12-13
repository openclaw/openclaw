import Foundation

public enum VoiceWakeTextUtils {
    private static let whitespaceAndPunctuation = CharacterSet.whitespacesAndNewlines
        .union(.punctuationCharacters)
        .union(.symbols)
    private static let wakePrefixFillers: Set<String> = [
        "a", "ah", "eh", "er", "erm", "hey", "hmm", "huh", "mhm", "mm", "oh", "uh", "um",
        "yo", "呃", "嗯", "啊", "诶", "欸",
    ]
    public typealias TrimWake = (String, [String]) -> String

    static func normalizeToken(_ token: String) -> String {
        token
            .trimmingCharacters(in: self.whitespaceAndPunctuation)
            .lowercased()
    }

    static func normalizedTokens(_ text: String) -> [String] {
        text
            .split(whereSeparator: { $0.isWhitespace })
            .map { self.normalizeToken(String($0)) }
            .filter { !$0.isEmpty }
    }

    private static func isASCIIWordScalar(_ scalar: UnicodeScalar) -> Bool {
        scalar.isASCII && CharacterSet.alphanumerics.contains(scalar)
    }

    private static func hasASCIIWordBoundaries(
        transcript: String,
        range: Range<String.Index>,
        trigger: String) -> Bool
    {
        guard trigger.unicodeScalars.contains(where: self.isASCIIWordScalar) else { return true }

        if range.lowerBound > transcript.startIndex {
            let beforeIndex = transcript.index(before: range.lowerBound)
            let beforeScalars = transcript[beforeIndex].unicodeScalars
            if beforeScalars.contains(where: self.isASCIIWordScalar) {
                return false
            }
        }

        if range.upperBound < transcript.endIndex {
            let afterScalars = transcript[range.upperBound].unicodeScalars
            if afterScalars.contains(where: self.isASCIIWordScalar) {
                return false
            }
        }

        return true
    }

    private static func bestRawTriggerMatch(
        transcript: String,
        triggers: [String]) -> (range: Range<String.Index>, normalizedTrigger: String)?
    {
        var bestMatch: (range: Range<String.Index>, normalizedTrigger: String, tokenCount: Int)?

        for trigger in triggers {
            let normalizedTokens = self.normalizedTokens(trigger)
            guard !normalizedTokens.isEmpty else { continue }
            let rawTrigger = trigger.trimmingCharacters(in: self.whitespaceAndPunctuation)
            let tokenCount = normalizedTokens.count
            var searchStart = transcript.startIndex
            while searchStart < transcript.endIndex,
                  let range = transcript.range(
                      of: rawTrigger,
                      options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive],
                      range: searchStart..<transcript.endIndex)
            {
                defer {
                    searchStart = transcript.index(after: range.lowerBound)
                }
                guard self.hasASCIIWordBoundaries(
                    transcript: transcript,
                    range: range,
                    trigger: rawTrigger)
                else { continue }

                if let bestMatch {
                    if range.lowerBound > bestMatch.range.lowerBound { continue }
                    if range.lowerBound == bestMatch.range.lowerBound,
                       tokenCount <= bestMatch.tokenCount
                    {
                        continue
                    }
                }

                bestMatch = (range, normalizedTokens.joined(separator: " "), tokenCount)
                break
            }
        }

        return bestMatch.map { (range: $0.range, normalizedTrigger: $0.normalizedTrigger) }
    }

    static func startsWithTrigger(transcript: String, triggers: [String]) -> Bool {
        let tokens = self.normalizedTokens(transcript)
        return triggers.contains { trigger in
            let triggerTokens = self.normalizedTokens(trigger)
            return !triggerTokens.isEmpty && tokens.starts(with: triggerTokens)
        }
    }

    public static func trimmedAfterTrigger(_ text: String, triggers: [String]) -> String {
        for trigger in triggers {
            let token = trigger.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !token.isEmpty else { continue }
            guard let range = text.range(
                of: token,
                options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive]) else { continue }
            return text[range.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return text
    }

    public static func trimmedAfterMatchedTrigger(_ text: String, triggers: [String]) -> String {
        guard let match = self.bestRawTriggerMatch(transcript: text, triggers: triggers) else {
            return self.trimmedAfterTrigger(text, triggers: triggers)
        }
        return String(text[match.range.upperBound...].drop { $0.isWhitespace || $0.isPunctuation })
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func textOnlyCommand(
        transcript: String,
        triggers: [String],
        minCommandLength: Int,
        trimWake: TrimWake) -> String?
    {
        guard !self.normalizeToken(transcript).isEmpty else { return nil }
        guard self.matchesTriggerPrefix(transcript: transcript, triggers: triggers) else { return nil }
        let trimmed = trimWake(transcript, triggers)
        guard !self.isFillerOnly(trimmed) else { return nil }
        guard trimmed.count >= minCommandLength else { return nil }
        return trimmed
    }

    public static func isTriggerOnly(
        transcript: String,
        triggers: [String],
        trimWake: TrimWake) -> Bool
    {
        guard self.matchesTriggerPrefix(transcript: transcript, triggers: triggers) else { return false }
        let trimmed = trimWake(transcript, triggers)
        return trimmed.isEmpty || self.isFillerOnly(trimmed)
    }

    private static func matchesTriggerPrefix(transcript: String, triggers: [String]) -> Bool {
        WakeWordGate.matchesTextOnly(text: transcript, triggers: triggers) &&
            (self.startsWithTrigger(transcript: transcript, triggers: triggers) ||
                self.hasOnlyFillerBeforeTrigger(transcript: transcript, triggers: triggers))
    }

    static func hasOnlyFillerBeforeTrigger(transcript: String, triggers: [String]) -> Bool {
        guard let match = self.bestRawTriggerMatch(transcript: transcript, triggers: triggers) else { return false }
        let prefixTokens = self.fillerTokens(transcript[..<match.range.lowerBound])
        return prefixTokens.allSatisfy { self.wakePrefixFillers.contains($0) }
    }

    private static func isFillerOnly(_ text: String) -> Bool {
        let tokens = self.fillerTokens(text)
        return !tokens.isEmpty && tokens.allSatisfy { self.wakePrefixFillers.contains($0) }
    }

    private static func fillerTokens(_ text: some StringProtocol) -> [String] {
        text
            .split(whereSeparator: {
                $0.isWhitespace || self.whitespaceAndPunctuation.contains($0.unicodeScalars.first!)
            })
            .map { self.normalizeToken(String($0)) }
            .filter { !$0.isEmpty }
    }

    public static func matchedTriggerWord(transcript: String, triggers: [String]) -> String? {
        if let rawMatch = self.bestRawTriggerMatch(transcript: transcript, triggers: triggers) {
            return rawMatch.normalizedTrigger
        }

        let transcriptTokens = self.normalizedTokens(transcript)
        guard !transcriptTokens.isEmpty else { return nil }

        var bestStartIndex = Int.max
        var bestTokenCount = -1
        var bestTokens: [String]?

        for trigger in triggers {
            let triggerTokens = self.normalizedTokens(trigger)
            guard !triggerTokens.isEmpty, transcriptTokens.count >= triggerTokens.count else { continue }
            for index in 0...(transcriptTokens.count - triggerTokens.count) {
                let candidate = transcriptTokens[index..<(index + triggerTokens.count)]
                guard candidate.elementsEqual(triggerTokens) else { continue }
                if index < bestStartIndex || (index == bestStartIndex && triggerTokens.count > bestTokenCount) {
                    bestStartIndex = index
                    bestTokenCount = triggerTokens.count
                    bestTokens = triggerTokens
                }
            }
        }

        return bestTokens?.joined(separator: " ")
    }
}
