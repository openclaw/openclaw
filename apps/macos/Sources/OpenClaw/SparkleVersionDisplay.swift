#if canImport(Sparkle)
import Foundation
import Sparkle

final class SparkleUpdateDriver: SPUStandardUserDriver {
    private let presentation = SparkleUpdatePresentation()

    init(hostBundle: Bundle) {
        super.init(hostBundle: hostBundle, delegate: self.presentation)
    }

    override func showUpdateFound(
        with appcastItem: SUAppcastItem,
        state: SPUUserUpdateState,
        reply: @escaping (SPUUserUpdateChoice) -> Void)
    {
        self.presentation.withStage(state.stage) {
            super.showUpdateFound(with: appcastItem, state: state, reply: reply)
        }
    }
}

@MainActor
final class SparkleUpdatePresentation: NSObject, @MainActor SPUStandardUserDriverDelegate {
    private var versionDisplay: SparkleVersionDisplay?

    func withStage(_ stage: SPUUserUpdateStage, show: () -> Void) {
        self.versionDisplay = stage == .downloaded || stage == .installing ? SparkleVersionDisplay() : nil
        defer { self.versionDisplay = nil }
        show()
    }

    func standardUserDriverRequestsVersionDisplayer() -> (any SUVersionDisplay)? {
        self.versionDisplay
    }
}

final class SparkleVersionDisplay: NSObject, SUVersionDisplay {
    func formatUpdateVersion(
        fromUpdate update: SUAppcastItem,
        andBundleDisplayVersion bundle: AutoreleasingUnsafeMutablePointer<NSString>,
        withBundleVersion build: String) -> String
    {
        let installed = bundle.pointee as String
        let offered = update.displayVersionString
        if installed == offered {
            bundle.pointee = "\(installed) (\(build))" as NSString
            return "\(installed) (\(build)) → \(offered) (\(update.versionString))"
        }
        return Self.comparison(installed: installed, offered: offered)
    }

    static func comparison(installed: String, offered: String, locale: Locale = .current) -> String {
        let versions = "\(installed) → \(offered)"
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        calendar.locale = locale
        guard let start = releaseDate(installed, calendar: calendar),
              let end = releaseDate(offered, calendar: calendar), end > start
        else { return versions }

        let formatter = DateComponentsFormatter()
        formatter.calendar = calendar
        formatter.allowedUnits = [.year, .month, .day]
        formatter.unitsStyle = .full
        formatter.zeroFormattingBehavior = .dropAll
        guard let gap = formatter.string(from: start, to: end) else { return versions }
        return "\(versions) (+\(gap))"
    }

    private static func releaseDate(_ version: String, calendar: Calendar) -> Date? {
        guard let match = version.wholeMatch(of: /([0-9]{4})\.([0-9]{1,2})\.([0-9]{1,2})(?:[-+].+)?/) else {
            return nil
        }
        let parts = DateComponents(year: Int(match.1), month: Int(match.2), day: Int(match.3))
        return parts.isValidDate(in: calendar) ? calendar.date(from: parts) : nil
    }
}
#endif
