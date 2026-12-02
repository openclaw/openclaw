import Foundation
import SwiftUI
import Testing
@testable import OpenClawChatUI

struct ChatPeerAuthorsTests {
    private static func message(_ id: String, role: String = "user", sender: (String, String)? = nil) throws
        -> OpenClawChatMessage
    {
        let meta = sender.map {
            #","__openclaw":{"id":"\#(id)","senderIdentity":{"type":"profile","id":"\#($0.0)"},"#
                + #""senderId":"\#($0.0)","senderName":"\#($0.1)"}"#
        } ?? #","__openclaw":{"id":"\#(id)"}"#
        let json = #"{"role":"\#(role)","content":"\#(id)"\#(meta)}"#
        return try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
    }

    @Test func `other people's runs show the name on top and the initials on the last message`() throws {
        let rows = try [
            Self.message("a", sender: ("obviyus", "obviyus")),
            Self.message("b", sender: ("obviyus", "obviyus")),
            Self.message("c", role: "assistant"),
            Self.message("d", sender: ("you", "Victor")),
            Self.message("e", sender: ("josh", "josh")),
            Self.message("f"),
        ].map(ChatTranscriptRow.message)
        let placements = ChatPeerAuthorship.placements(in: rows, viewerProfileID: "you")
        func placement(_ index: Int) -> ChatPeerPlacement? {
            guard case let .message(message) = rows[index] else { return nil }
            return placements[message.presentationID]
        }
        #expect(placement(0)?.showsName == true)
        #expect(placement(0)?.showsInitials == false)
        #expect(placement(1)?.showsName == false)
        #expect(placement(1)?.showsInitials == true)
        // Yours, the agent's, and a message with no recorded sender stay where they were.
        #expect(placement(2) == nil)
        #expect(placement(3) == nil)
        #expect(placement(5) == nil)
        #expect(placement(4)?.author.name == "josh")
    }

    @Test func `without knowing who you are nothing moves`() throws {
        let rows = try [Self.message("a", sender: ("obviyus", "obviyus"))].map(ChatTranscriptRow.message)
        #expect(ChatPeerAuthorship.placements(in: rows, viewerProfileID: nil).isEmpty)
    }

    @Test func `the hue matches the web's identity hue`() {
        // ui/src/lib/identity-avatar.ts on the same IDs (board 02-M1): 3, 288 and 59.
        #expect(OpenClawChatParticipantColors.hue(for: "mock-user-obviyus") == 3)
        #expect(OpenClawChatParticipantColors.hue(for: "mock-user-josh") == 288)
        #expect(OpenClawChatParticipantColors.hue(for: "mock-user-mariana") == 59)
    }

    @Test func `initials take the first two words`() {
        #expect(OpenClawChatParticipantColors.initials(for: "Mariana Albuquerque Fontes") == "MA")
        #expect(OpenClawChatParticipantColors.initials(for: "obviyus") == "O")
    }

    @Test func `a reactions pill takes the color of the bubble it hangs from`() {
        for scheme in [ColorScheme.light, .dark] {
            let josh = OpenClawChatParticipantColors.hue(for: "mock-user-josh")
            #expect(ChatReactionPillLabel.bubbleFill(peerHue: josh, scheme: scheme, accent: nil)
                == OpenClawChatParticipantColors.bubble(hue: josh, scheme: scheme))
            #expect(ChatReactionPillLabel.bubbleFill(peerHue: nil, scheme: scheme, accent: nil)
                == OpenClawChatTheme.userBubbleSurface(in: scheme, accent: nil))
        }
    }
}
