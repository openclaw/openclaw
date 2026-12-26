#if canImport(Sparkle)
import AppKit
import Foundation
import Sparkle

final class SparkleUpdateDriver: SPUStandardUserDriver {
    private let presentation = SparkleUpdatePresentation()
    private let hostBundle: Bundle
    private var currentUpdate: SUAppcastItem?

    init(hostBundle: Bundle) {
        self.hostBundle = hostBundle
        super.init(hostBundle: hostBundle, delegate: self.presentation)
    }

    override func showUpdateFound(
        with appcastItem: SUAppcastItem,
        state: SPUUserUpdateState,
        reply: @escaping (SPUUserUpdateChoice) -> Void)
    {
        self.currentUpdate = appcastItem
        self.presentation.withStage(state.stage) {
            super.showUpdateFound(with: appcastItem, state: state, reply: reply)
        }
    }

    override func showReady(toInstallAndRelaunch reply: @escaping (SPUUserUpdateChoice) -> Void) {
        super.showReady(toInstallAndRelaunch: reply)
        guard let update = self.currentUpdate,
              let build = self.hostBundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String
        else { return }
        self.currentUpdate = nil
        let installed = self.hostBundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? build
        let comparison = SparkleVersionDisplay.comparison(
            installed: installed,
            build: build,
            offered: update.displayVersionString,
            offeredBuild: update.versionString)
        self.showInstallComparison(comparison, in: NSApp.windows)
    }

    func showInstallComparison(_ comparison: String, in windows: [NSWindow]) {
        guard let window = windows.first(where: { ($0.defaultButtonCell?.controlView as? NSButton)?.target === self })
        else { return }
        let label = NSTextField(wrappingLabelWithString: comparison)
        label.alignment = .center
        label.preferredMaxLayoutWidth = window.frame.width - 32
        label.setFrameSize(NSSize(width: window.frame.width, height: label.fittingSize.height + 8))
        let accessory = NSTitlebarAccessoryViewController()
        accessory.view = label
        window.addTitlebarAccessoryViewController(accessory)
    }

    override func dismissUpdateInstallation() {
        self.currentUpdate = nil
        super.dismissUpdateInstallation()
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
        }
        return Self.comparison(installed: installed, build: build, offered: offered, offeredBuild: update.versionString)
    }

    static func comparison(installed: String, build: String, offered: String, offeredBuild: String) -> String {
        if installed == offered {
            return "\(installed) (\(build)) → \(offered) (\(offeredBuild))"
        }
        return self.comparison(installed: installed, offered: offered)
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
