import SwiftUI
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

struct ChatViewTypeNestingTests {
    @Test @MainActor func `transcript types stay small`() {
        let types: [(String, Any.Type)] = [
            ("root", RootTabs.Body.self),
            ("chat tab", ChatProTab.Body.self),
            ("chat", OpenClawChatView.Body.self),
            ("cell", ChatTranscriptCell.Body.self),
            ("cell content", ChatTranscriptCellContent.Body.self),
            ("message row", ChatTranscriptMessageRow.Body.self),
            ("message content", ChatTranscriptMessageContent.Body.self),
        ]
        for (name, type) in types {
            let length = String(reflecting: type).count
            #expect(length < 60000, "\(name) has a \(length)-character type")
        }
    }
}
