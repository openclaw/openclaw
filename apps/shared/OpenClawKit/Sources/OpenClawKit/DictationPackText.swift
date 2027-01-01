#if !os(watchOS)
import Foundation

extension DictationPack {
    public var sizeText: String {
        String(format: String(localized: "%lld MB"), Int64((Double(self.downloadBytes) / 1_000_000).rounded()))
    }

    public func offerText(localeID: String) -> String {
        let code = Locale.Language(identifier: localeID).languageCode?.identifier ?? localeID
        return String(
            format: String(localized: """
            Download the %1$@ voice pack (%2$@). Once it is ready, your audio stays on this device. \
            Until then, dictation uses the system's speech recognition.
            """),
            Locale.current.localizedString(forLanguageCode: code) ?? code,
            self.sizeText)
    }
}

extension DictationPackStore {
    public func statusText(of pack: DictationPack) -> String {
        switch self.status(of: pack) {
        case .notDownloaded:
            String(format: String(localized: "Not downloaded · %@"), pack.sizeText)
        case let .downloading(fraction):
            String(
                format: String(localized: "Downloading… %@"),
                fraction.formatted(.percent.precision(.fractionLength(0))))
        case .downloaded:
            String(format: String(localized: "Downloaded · %@"), pack.sizeText)
        case .failed(.interrupted):
            String(localized: "Download stopped. Try again to continue.")
        case .failed(.storage):
            String(localized: "Not enough storage for this voice pack.")
        }
    }

    public static func uncoveredText(localeID: String) -> String {
        let code = Locale.Language(identifier: localeID).languageCode?.identifier ?? localeID
        return String(
            format: String(localized: "Not available in %@"),
            Locale.current.localizedString(forLanguageCode: code) ?? code)
    }
}
#endif
