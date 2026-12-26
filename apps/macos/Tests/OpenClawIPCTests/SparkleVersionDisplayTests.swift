#if canImport(Sparkle)
import AppKit
import Foundation
import Sparkle
import Testing
@testable import OpenClaw

struct SparkleVersionDisplayTests {
    @MainActor
    @Test func `only install prompts request the comparison`() {
        let presentation = SparkleUpdatePresentation()
        #expect(presentation.standardUserDriverRequestsVersionDisplayer() == nil)
        for stage in [SPUUserUpdateStage.downloaded, .installing] {
            presentation.withStage(stage) {
                #expect(presentation.standardUserDriverRequestsVersionDisplayer() is SparkleVersionDisplay)
            }
            #expect(presentation.standardUserDriverRequestsVersionDisplayer() == nil)
        }
        presentation.withStage(.notDownloaded) {
            #expect(presentation.standardUserDriverRequestsVersionDisplayer() == nil)
        }
    }

    @MainActor
    @Test func `Sparkle startup failure offers recovery without exposing the diagnostic`() {
        let diagnostic = "invalid-host-version-diagnostic"
        let error = NSError(domain: "Sparkle", code: 1, userInfo: [NSLocalizedDescriptionKey: diagnostic])
        let alert = SparkleUpdaterController.startupFailureAlert(for: error)

        #expect(!alert.messageText.isEmpty)
        #expect(!alert.messageText.contains(diagnostic))
        #expect(!alert.informativeText.contains(diagnostic))
        #expect(alert.informativeText.contains("OpenClaw"))
        #expect(!alert.informativeText.contains("%@"))
    }

    @MainActor
    @Test func `fresh download decorates only the window whose default button targets this driver`() throws {
        let driver = SparkleUpdateDriver(hostBundle: .main)
        let otherDriver = SparkleUpdateDriver(hostBundle: .main)
        func window(for target: SparkleUpdateDriver) -> NSWindow {
            let window = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 400, height: 107),
                styleMask: .titled,
                backing: .buffered,
                defer: true)
            let button = NSButton(title: "Install", target: target, action: nil)
            window.contentView?.addSubview(button)
            button.keyEquivalent = "\r"
            return window
        }
        let other = window(for: otherDriver)
        let ready = window(for: driver)
        let originalButton = try #require(ready.defaultButtonCell)
        let comparison = "2026.12.7 → 2026.12.11 (+4 days)"
        driver.showInstallComparison(comparison, in: [other, ready])

        #expect(other.titlebarAccessoryViewControllers.isEmpty)
        #expect(ready.defaultButtonCell === originalButton)
        let label = try #require(ready.titlebarAccessoryViewControllers.first?.view as? NSTextField)
        #expect(label.stringValue == comparison)
    }

    @Test func `distinguishes rebuilds without adding a zero day gap`() {
        let text = SparkleVersionDisplay.comparison(
            installed: "2026.12.7",
            build: "2026120700",
            offered: "2026.12.7",
            offeredBuild: "2026120701")
        #expect(text == "2026.12.7 (2026120700) → 2026.12.7 (2026120701)")
    }

    @Test func `compares release dates`() {
        let english = Locale(identifier: "en_US")
        let versions = SparkleVersionDisplay.comparison(installed: "2026.12.7", offered: "2026.12.11", locale: english)
        #expect(versions == "2026.12.7 → 2026.12.11 (+4 days)")
        let longer = SparkleVersionDisplay.comparison(
            installed: "2023.12.30-beta.1",
            offered: "2025.2.2",
            locale: english)
        #expect(longer == "2023.12.30-beta.1 → 2025.2.2 (+1 year, 1 month, 3 days)")
        let leap = SparkleVersionDisplay.comparison(installed: "2024.2.28", offered: "2024.3.1", locale: english)
        #expect(leap == "2024.2.28 → 2024.3.1 (+2 days)")
    }

    @Test(arguments: ["dev", "2026.2.29", "2026.3.1-beta.1", "2026.3.2"])
    func `omits unreliable gaps`(installed: String) {
        #expect(SparkleVersionDisplay
            .comparison(installed: installed, offered: "2026.3.1") == "\(installed) → 2026.3.1")
    }
}
#endif
