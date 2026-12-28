import XCTest
@testable import OpenClawChatUI

final class ChatComposerPrimaryRoleTests: XCTestCase {
    private func role(
        draft: Bool = false,
        reply: Bool = false,
        sentJustNow: Bool = false,
        abortableElsewhere: Bool = false,
        elsewhere: Bool = false,
        blocking: Bool = false,
        capture: Bool = false,
        talk: Bool = true,
        live: Bool = false) -> ChatComposerPrimaryRole?
    {
        ChatComposerPrimaryRole.resolve(
            hasDraftToSend: draft,
            hasReplyToStop: reply || sentJustNow || abortableElsewhere,
            hasReplyRunningElsewhere: elsewhere,
            // A reply this client can stop is always blocking run activity.
            hasBlockingRunActivity: blocking || reply || elsewhere || abortableElsewhere,
            isLocalVoiceCaptureActive: capture,
            talk: live ? .live(canStop: reply || abortableElsewhere) : (talk ? .available : .unavailable))
    }

    func testLiveTalkLeavesPrimarySlotEmptyWithoutAnAbortableRun() {
        XCTAssertNil(self.role(live: true))
        // No inert Stop for a reply we cannot abort.
        XCTAssertNil(self.role(elsewhere: true, live: true))
        XCTAssertNil(self.role(sentJustNow: true, live: true))
    }

    func testLiveTalkSendsTheDraftBesideTheCall() {
        XCTAssertEqual(self.role(draft: true, live: true), .send)
        XCTAssertEqual(self.role(draft: true, elsewhere: true, live: true), .send)
        XCTAssertEqual(self.role(draft: true, reply: true, live: true), .send)
        XCTAssertEqual(self.role(reply: true, live: true), .stop)
    }

    func testIdleComposerFollowsTheDraft() {
        XCTAssertEqual(self.role(), .talk)
        XCTAssertEqual(self.role(draft: true), .send)
        // Without Talk there is nothing to start, so the empty field shows a disabled Send.
        XCTAssertEqual(self.role(talk: false), .send)
    }

    func testRunStartedByTalkShowsStopWithOrWithoutLiveTalk() {
        XCTAssertEqual(self.role(abortableElsewhere: true, live: true), .stop)
        XCTAssertEqual(self.role(abortableElsewhere: true), .stop)
    }

    func testRunningReplyShowsStopOnlyWhileTheDraftIsEmpty() {
        XCTAssertEqual(self.role(reply: true), .stop)
        XCTAssertEqual(self.role(draft: true, reply: true), .send)
        XCTAssertEqual(self.role(abortableElsewhere: true), .stop)
        XCTAssertEqual(self.role(draft: true, abortableElsewhere: true), .send)
    }

    func testSendGoesStraightToStop() {
        // The tap clears the field and marks the send, so the button is Stop until the reply registers.
        XCTAssertEqual(self.role(sentJustNow: true), .stop)
        XCTAssertEqual(self.role(sentJustNow: true, talk: false), .stop)
        XCTAssertEqual(self.role(reply: true, sentJustNow: true), .stop)
        // A new message typed in that window can be sent, like during a running reply.
        XCTAssertEqual(self.role(draft: true, sentJustNow: true), .send)
        // Without the mark (offline queue, local command, timeout) an empty field is Talk again.
        XCTAssertEqual(self.role(), .talk)
    }

    func testReplyThisClientCannotStopShowsStop() {
        XCTAssertEqual(self.role(elsewhere: true), .stop)
        XCTAssertEqual(self.role(draft: true, elsewhere: true), .send)
        // Dictation keeps its own stop control; the primary button does not add a second one.
        XCTAssertEqual(self.role(elsewhere: true, capture: true), .send)
    }

    func testOtherActivityNeverOffersTalk() {
        XCTAssertEqual(self.role(blocking: true), .send)
        XCTAssertEqual(self.role(capture: true), .send)
        XCTAssertEqual(self.role(draft: true, blocking: true), .send)
    }

    func testTalkReadsWhatItDoesAndOnlyLiveStatus() {
        let idle = ChatComposerPrimaryAccessibility.talk(isActive: false, isConnected: true, liveStatus: "")
        XCTAssertEqual(idle, .init(label: "Start voice conversation", value: "", hint: ""))
        let offline = ChatComposerPrimaryAccessibility.talk(isActive: false, isConnected: false, liveStatus: "")
        XCTAssertEqual(offline.value, "")
        XCTAssertEqual(offline.hint, "Voice conversations aren’t available while disconnected.")
        let active = ChatComposerPrimaryAccessibility.talk(isActive: true, isConnected: true, liveStatus: "Listening")
        XCTAssertEqual(active, .init(label: "End voice conversation", value: "Listening", hint: ""))
    }

    func testSendHintOnlyWhileAReplyKeepsRunning() {
        XCTAssertEqual(
            ChatComposerPrimaryAccessibility.send(isEnabled: true, isReplyRunning: false, sendKeepsReply: true),
            .init(label: "Send message", value: "", hint: ""))
        XCTAssertEqual(
            ChatComposerPrimaryAccessibility.send(isEnabled: true, isReplyRunning: true, sendKeepsReply: true).hint,
            "Sends without stopping the reply. Clear your message to show Stop response.")
        // Interrupt mode stops the reply on send, so the hint would be false there.
        XCTAssertEqual(
            ChatComposerPrimaryAccessibility.send(isEnabled: true, isReplyRunning: true, sendKeepsReply: false).hint,
            "")
        XCTAssertEqual(
            ChatComposerPrimaryAccessibility.send(isEnabled: false, isReplyRunning: true, sendKeepsReply: true).hint,
            "Clear your message and remove attachments to show Stop response.")
    }

    func testStopAlwaysSaysStopResponse() {
        XCTAssertEqual(
            ChatComposerPrimaryAccessibility.stop(canStop: true, isStopping: false),
            .init(label: "Stop response", value: "", hint: ""))
        XCTAssertEqual(
            ChatComposerPrimaryAccessibility.stop(canStop: false, isStopping: false),
            .init(label: "Stop response", value: "", hint: "Can’t stop this reply from this device right now."))
        XCTAssertEqual(
            ChatComposerPrimaryAccessibility.stop(canStop: true, isStopping: true),
            .init(label: "Stop response", value: "Stopping", hint: ""))
    }
}
