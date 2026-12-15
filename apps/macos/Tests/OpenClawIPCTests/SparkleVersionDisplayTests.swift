#if canImport(Sparkle)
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
