import Foundation
import Testing
@testable import OpenClawKit

struct OpenClawIDClientRecoveryKitTests {
    private typealias Context = OpenClawIDClientRecoveryContext

    private let ownerKit = #"{"accountId":"acct-a","checksum":"38C7oZhJRUdP85IQYSOX_7r-AbeUAgXGofvb7EXmY5M","#
        + #""clawId":"claw-a","generation":"g1","kind":"client-recovery","#
        + #""role":"owner","rootPin":"pin-a","#
        + #""secret":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8","v":2}"#
    private let memberKit = #"{"accountId":"acct-a","checksum":"0yFBLOFfLWr_5hN5li8zuFMRL09wfR2Qa7N-4ZZ_Vm4","#
        + #""clawId":"claw-a","generation":"g1","kind":"client-recovery","#
        + #""role":"member","rootPin":"pin-a","#
        + #""secret":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8","v":2}"#

    private func context(
        _ role: Context.Role,
        clawID: String = "claw-a",
        generation: String = "g1",
        rootPin: String = "pin-a",
        accountID: String = "acct-a") -> Context
    {
        Context(role: role, clawID: clawID, generation: generation, rootPin: rootPin, accountID: accountID)
    }

    @Test func `matches TypeScript seeds`() throws {
        let owner = try self.context(.owner).withRecoverySeed(from: self.ownerKit) { OpenClawIDNodeIdentity.hex($0) }
        let member = try self.context(.member).withRecoverySeed(from: self.memberKit) { OpenClawIDNodeIdentity.hex($0) }
        #expect(owner == "a393ed77ca3dd73886f4274cf92d23daaeec73420d445ab686b0075c4468ccf8")
        #expect(member == "aba37ab7dd922daba937bc0c293050859f9f0e02bb9e1c13036c94e1c45a02f9")
    }

    @Test func `propagates consumer failure`() {
        #expect(throws: CancellationError.self) {
            try self.context(.owner).withRecoverySeed(from: self.ownerKit) { _ in throw CancellationError() }
        }
    }

    @Test func `requires original trust context`() {
        for expected in [
            self.context(.owner),
            self.context(.member, clawID: "other"),
            self.context(.member, generation: "g2"),
            self.context(.member, rootPin: "other"),
            self.context(.member, accountID: "other"),
        ] {
            self.expectRejection(self.memberKit, expected: expected)
        }
        self.expectRejection(self.ownerKit, expected: self.context(.member))
    }

    @Test func `rejects noncanonical damaged and legacy kits`() {
        for text in [
            "OCK1", "OCM1", " " + self.ownerKit, String(repeating: " ", count: 8193),
            self.ownerKit.replacingOccurrences(of: #""v":2"#, with: #""v":1"#),
            self.ownerKit.replacingOccurrences(of: "38C7", with: "28C7"),
            self.ownerKit.replacingOccurrences(of: "AAECA", with: "BAECA"),
            self.ownerKit.replacingOccurrences(of: "AAECA", with: ""),
            self.ownerKit.replacingOccurrences(of: "{", with: #"{"role":"owner","#),
            self.ownerKit.replacingOccurrences(of: "{", with: #"{"scope":"admin","#),
            self.memberKit.replacingOccurrences(of: "member", with: "owner"),
        ] {
            self.expectRejection(text, expected: self.context(.owner))
        }
    }

    private func expectRejection(_ text: String, expected: Context) {
        #expect(throws: OpenClawIDNodeEnrollmentError.malformed) {
            try expected.withRecoverySeed(from: text) { _ in Issue.record("Unexpected seed consumption") }
        }
    }
}
