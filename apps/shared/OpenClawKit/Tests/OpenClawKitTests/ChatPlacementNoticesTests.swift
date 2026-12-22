import Foundation
import Testing
@testable import OpenClawChatUI

@MainActor
struct ChatPlacementNoticesTests {
    private func placement(state: String = "active", _ fields: String) throws -> OpenClawChatSessionEntry.Placement {
        try JSONDecoder().decode(
            OpenClawChatSessionEntry.Placement.self,
            from: Data(#"""
            {"state":"\#(state)","generation":1,"createdAtMs":1,"updatedAtMs":2,"stateChangedAtMs":2,\#(fields)}
            """#.utf8))
    }

    @Test func `a transferring update is a ring with the Gateway's bytes and no action`() throws {
        let notices = try ChatPlacementNotices(self.placement(
            #""workerRuntimeInstall":{"phase":"transferring","transferredBytes":42000000,"#
                + #""totalBytes":100000000,"startedAtMs":1,"updatedAtMs":2}"#))
        let status = try #require(notices.preparingStatus)
        #expect(status.text.hasPrefix("Preparing session · "))
        #expect(status.tone == .progress)
        #expect(status.progress == 0.42)
        #expect(status.action == nil)
        #expect(!status.isWide)
    }

    @Test func `installing the update is the spinner without a number`() throws {
        let notices = try ChatPlacementNotices(self.placement(
            #""workerRuntimeInstall":{"phase":"installing","transferredBytes":100,"totalBytes":100,"#
                + #""startedAtMs":1,"updatedAtMs":2}"#))
        let status = try #require(notices.preparingStatus)
        #expect(status.text == "Installing the update…")
        #expect(status.progress == nil)
    }

    @Test func `a critical disk stays in the strip and a warning is a toast`() throws {
        let critical = try ChatPlacementNotices(self.placement(
            #""diskSpace":{"status":"critical","availableBytes":2,"totalBytes":100,"observedAtMs":1}"#))
        let status = try #require(critical.diskStatus)
        #expect(status.text == "Cloud disk 98% full")
        #expect(status.tone == .critical)
        #expect(status.action == nil)
        #expect(critical.diskWarningToast == nil)

        let warning = try ChatPlacementNotices(self.placement(
            #""diskSpace":{"status":"warning","availableBytes":14,"totalBytes":100,"observedAtMs":1}"#))
        #expect(warning.diskStatus == nil)
        #expect(warning.diskWarningToast?.text.hasPrefix("Cloud disk 86% full · ") == true)

        let fine = try ChatPlacementNotices(self.placement(
            #""diskSpace":{"status":"ok","availableBytes":90,"totalBytes":100,"observedAtMs":1}"#))
        #expect(fine.diskStatus == nil)
        #expect(fine.diskWarningToast == nil)
    }

    @Test func `the disk is read only while the device is active`() throws {
        let draining = try ChatPlacementNotices(self.placement(
            state: "draining",
            #""diskSpace":{"status":"critical","availableBytes":2,"totalBytes":100,"observedAtMs":1}"#))
        #expect(draining.diskStatus == nil)
    }

    @Test func `the disk and the update rank below the connection`() {
        #expect(OpenClawChatStatusPriority.preparingSession < OpenClawChatStatusPriority.reconnecting)
        #expect(OpenClawChatStatusPriority.diskCritical < OpenClawChatStatusPriority.preparingSession)
    }

    @Test func `the transferred amount drops the unit it shares with the total`() {
        let mb = ChatPlacementNotices.transferred(42_000_000, of: 100_000_000)
        #expect(mb == "42")
        let mixed = ChatPlacementNotices.transferred(900_000, of: 2_000_000_000)
        #expect(mixed.hasSuffix("KB"))
    }

    @Test func `the low-disk toast shows once per chat visit and leaves with the chat or the warning`() {
        var visit = ChatDiskWarningVisit()
        let opened = visit.update(sessionKey: "a", warning: true)
        #expect(opened.post)
        #expect(opened.dismiss == nil)
        visit.posted(toastID: 7)

        let critical = visit.update(sessionKey: "a", warning: false)
        #expect(!critical.post)
        #expect(critical.dismiss == 7)
        let backToWarning = visit.update(sessionKey: "a", warning: true)
        #expect(!backToWarning.post)

        visit.posted(toastID: nil)
        _ = visit.update(sessionKey: "a", warning: true)
        visit.posted(toastID: 9)
        let healthyChat = visit.update(sessionKey: "b", warning: false)
        #expect(!healthyChat.post)
        #expect(healthyChat.dismiss == 9)

        let newVisit = visit.update(sessionKey: "a", warning: true)
        #expect(newVisit.post)
        #expect(newVisit.dismiss == nil)
    }
}
