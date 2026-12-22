import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

/// How an ended or interrupted OpenClaw ID sign-in reads, and when it offers Sign In.
struct OpenClawIDConnectionIssueTests {
    private static let claw = "carol.example.test"
    private static let now: Int64 = 1_800_000_000

    @Test func `route errors read as plain language and only an ended sign in offers sign in`() {
        let ended = MacOpenClawIDConnectionIssue(OpenClawIDDeviceRouteError.signInRequired, claw: Self.claw)
        #expect(ended == .signInEnded(claw: Self.claw))
        #expect(ended?.offersSignIn == true)
        #expect(ended?.message == "Your OpenClaw ID sign-in has ended. Sign in again to reconnect to \(Self.claw).")

        let outage = MacOpenClawIDConnectionIssue(OpenClawIDDeviceRouteError.renewalUnavailable, claw: Self.claw)
        #expect(outage?.offersSignIn == false)
        #expect(outage?.message.contains("Sign in again") == false)
        #expect(outage?.message.contains("keeps trying") == true)

        let trust = MacOpenClawIDConnectionIssue(OpenClawIDDeviceRouteError.trustUnavailable, claw: Self.claw)
        #expect(trust?.offersSignIn == false)
        #expect(trust?.message.contains(Self.claw) == true)

        #expect(MacOpenClawIDConnectionIssue(URLError(.timedOut), claw: Self.claw) == nil)
        for error in [OpenClawIDDeviceRouteError.signInRequired, .renewalUnavailable, .trustUnavailable] {
            // Regression: these rendered as "OpenClawKit.OpenClawIDDeviceRouteError error 0".
            #expect(!error.localizedDescription.contains("OpenClawIDDeviceRouteError"))
        }
    }

    @Test func `dashboard failure offers sign in instead of reload only when the sign in ended`() {
        let ended = DashboardManager.failureCopy(
            error: OpenClawIDDeviceRouteError.signInRequired, joinedClaw: true,
            issue: .signInEnded(claw: Self.claw))
        #expect(ended.offersSignIn)
        #expect(ended.title == "Sign in to reconnect")

        let outage = DashboardManager.failureCopy(
            error: OpenClawIDDeviceRouteError.renewalUnavailable, joinedClaw: true,
            issue: .renewalUnavailable(claw: Self.claw))
        #expect(!outage.offersSignIn)
        #expect(outage.detail?.contains("Reload") == true)

        let other = DashboardManager.failureCopy(error: URLError(.timedOut), joinedClaw: true)
        #expect(!other.offersSignIn)

        let page = DashboardFailurePage.html(
            title: ended.title, message: ended.message, detail: ended.detail, url: nil,
            primaryButton: DashboardFailurePage.openClawIDSignInAgainButton)
        #expect(page.contains(".postMessage({type:'openclaw-id-sign-in-again'})"))
        #expect(page.contains(">Sign In…</button>"))
        #expect(!page.contains("id=\"dashboard-reload\""))
        #expect(page.contains("Connection Settings…"))
    }

    @Test func `a saved refresh token means the sign in has not ended`() {
        let member = Self.device(memberAccountID: "acct_bob")
        let expired = Self.session(account: "acct_bob", expiresIn: -60, refreshToken: "rt")
        // An issuer or Discovery outage keeps the refresh token; renewal retries without asking.
        #expect(!MacOpenClawIDDeviceStore.signInEnded(saved: expired, device: member, now: Self.now))
        #expect(!MacOpenClawIDDeviceStore.signInEnded(
            saved: Self.session(account: "acct_bob", expiresIn: 3600, refreshToken: nil), device: member,
            now: Self.now))
        // The route needs more than a minute left; a renewable session in its last minute is an outage.
        #expect(!MacOpenClawIDDeviceStore.signInEnded(
            saved: Self.session(account: "acct_bob", expiresIn: 30, refreshToken: "rt"), device: member,
            now: Self.now))
        #expect(MacOpenClawIDDeviceStore.signInEnded(
            saved: Self.session(account: "acct_bob", expiresIn: 30, refreshToken: nil), device: member,
            now: Self.now))
        // `invalid_grant` deletes the session; one without a refresh token can't be renewed.
        #expect(MacOpenClawIDDeviceStore.signInEnded(saved: nil, device: member, now: Self.now))
        #expect(MacOpenClawIDDeviceStore.signInEnded(
            saved: Self.session(account: "acct_bob", expiresIn: -60, refreshToken: nil), device: member,
            now: Self.now))
        // Another account's session can't re-read a member device's claw.
        #expect(MacOpenClawIDDeviceStore.signInEnded(
            saved: Self.session(account: "acct_eve", expiresIn: 3600, refreshToken: "rt"), device: member,
            now: Self.now))
    }

    @Test func `settings explains an outage without asking to sign in`() {
        let outage = OpenClawIDSettingsModel.message(OpenClawIDDeviceRouteError.renewalUnavailable, claw: Self.claw)
        #expect(outage?.contains("Sign in again") == false)
        let ended = OpenClawIDSettingsModel.message(OpenClawIDDeviceRouteError.signInRequired, claw: Self.claw)
        #expect(ended?.contains("Sign in again to reconnect to \(Self.claw)") == true)
        #expect(OpenClawIDSettingsModel.message(MacOpenClawIDSignInError.cancelled, claw: Self.claw) == nil)
        #expect(OpenClawIDSettingsModel.message(
            MacOpenClawIDSignInAgainError.differentAccount(claw: Self.claw), claw: Self.claw)?
            .contains("account this Mac joined \(Self.claw) with") == true)
    }

    @MainActor @Test func `menu offers sign in only while connected to a claw whose sign in ended`() {
        let ended = StatusMenuDescriptor.build(from: .init(connection: .degraded, openClawIDSignInEnded: true))
        #expect(ended.sections.flatMap(\.entries).contains { $0.id == "action.openClawIDSignInAgain" })
        let fine = StatusMenuDescriptor.build(from: .init(connection: .degraded))
        #expect(!fine.sections.flatMap(\.entries).contains { $0.id == "action.openClawIDSignInAgain" })
    }

    private static func device(memberAccountID: String?) -> MacOpenClawIDDevice {
        .init(
            hostname: self.claw,
            clawID: "claw_1",
            discoveryOrigin: URL(string: "https://discovery.example.test")!,
            deviceEnrollmentID: UUID(),
            nodeEnrollmentID: nil,
            approvedWith: .invite,
            memberRole: memberAccountID == nil ? nil : "member",
            memberAccountID: memberAccountID)
    }

    private static func session(
        account: String, expiresIn: Int64, refreshToken: String?) -> OpenClawIDDiscoverySession
    {
        .init(token: "ds", accountID: account, email: nil, expiresAt: self.now + expiresIn, refreshToken: refreshToken)
    }
}
