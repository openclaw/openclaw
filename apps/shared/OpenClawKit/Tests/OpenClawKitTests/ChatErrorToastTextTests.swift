import Testing
@testable import OpenClawChatUI

struct ChatErrorToastTextTests {
    @Test func `a failure over a transcript becomes the toast's words`() {
        #expect(chatErrorToastText("Couldn’t change the model.", transcriptHasContent: true) ==
            "Couldn’t change the model.")
        #expect(chatErrorToastText("  Couldn’t fork this chat.\n", transcriptHasContent: true) ==
            "Couldn’t fork this chat.")
    }

    @Test func `failures with another home never become a toast`() {
        // An empty transcript shows the failure in place, with Try again.
        #expect(chatErrorToastText("Couldn’t load this chat.", transcriptHasContent: false) == nil)
        // A lost connection has its own notice.
        #expect(chatErrorToastText("gateway not connected", transcriptHasContent: true) == nil)
        // Missing plans on an older Gateway aren't something the person just did.
        #expect(chatErrorToastText(
            OpenClawChatTransportUpgradeMessage.progressCardAgentScope, transcriptHasContent: true) == nil)
        #expect(chatErrorToastText(nil, transcriptHasContent: true) == nil)
        #expect(chatErrorToastText(" ", transcriptHasContent: true) == nil)
    }

    @Test func `an empty chat that couldn't load names what failed and never shows the raw error`() {
        let unknown = chatLoadFailurePresentation(for: "INVALID_REQUEST: session store returned 500")
        #expect(unknown.title == "Couldn’t load this chat")
        #expect(unknown.message == nil)
        #expect(unknown.systemImage == "exclamationmark.bubble")

        let timeout = chatLoadFailurePresentation(for: "chat.history timed out after 15000ms")
        #expect(timeout.title == "Couldn’t load this chat")
        #expect(timeout.message == "The gateway took too long to respond.")

        let offline = chatLoadFailurePresentation(for: "gateway not connected")
        #expect(offline.title == "Couldn’t load this chat")
        #expect(offline.message == "Reconnect to your gateway to continue.")
        #expect(offline.systemImage == "wifi.slash")
    }
}
