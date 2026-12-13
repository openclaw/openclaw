import XCTest
@testable import OpenClawChatUI

final class ChatComposerPrimaryRoleTests: XCTestCase {
    private func role(
        draft: Bool = false,
        followUp: Bool = false,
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
            hasDraftToSend: draft || followUp,
            hasFollowUpDraft: followUp,
            hasReplyToStop: reply || sentJustNow || abortableElsewhere,
            hasReplyRunningElsewhere: elsewhere,
            // A reply this client can stop is always blocking run activity.
            hasBlockingRunActivity: blocking || reply || elsewhere || abortableElsewhere,
            isLocalVoiceCaptureActive: capture,
            talk: live ? .live(canStop: reply || abortableElsewhere) : (talk ? .available : .unavailable))
    }

    func testLiveTalkLeavesPrimarySlotEmptyWithoutAnAbortableRun() {
        XCTAssertNil(self.role(live: true))
        // No inert Stop for a reply we cannot abort, and no Send for the draft held under the call row.
        XCTAssertNil(self.role(elsewhere: true, live: true))
        XCTAssertNil(self.role(sentJustNow: true, live: true))
        XCTAssertNil(self.role(followUp: true, live: true))
    }

    func testIdleComposerFollowsTheDraft() {
        XCTAssertEqual(self.role(), .talk)
        XCTAssertEqual(self.role(followUp: true), .send)
        // A draft that cannot go out yet (offline, a tile still preparing or failed) shows a disabled Send.
        XCTAssertEqual(self.role(draft: true), .send)
        // Without Talk there is nothing to start, so the empty field shows a disabled Send.
        XCTAssertEqual(self.role(talk: false), .send)
    }

    func testRunStartedByTalkShowsStopWithOrWithoutLiveTalk() {
        XCTAssertEqual(self.role(abortableElsewhere: true, live: true), .stop)
        XCTAssertEqual(self.role(followUp: true, reply: true, live: true), .stop)
        XCTAssertEqual(self.role(abortableElsewhere: true), .stop)
    }

    func testDetachedRunShowsSendForAFollowUpAndStopForAHeldAttachment() {
        XCTAssertEqual(self.role(followUp: true, abortableElsewhere: true), .send)
        XCTAssertEqual(self.role(draft: true, abortableElsewhere: true), .stop)
    }

    func testRunningReplyShowsSendOnlyForAFollowUpDraft() {
        XCTAssertEqual(self.role(reply: true), .stop)
        XCTAssertEqual(self.role(followUp: true, reply: true), .send)
        XCTAssertEqual(self.role(draft: true, reply: true), .stop)
    }

    func testSendGoesStraightToStop() {
        // The tap marks the send: while the draft is still being saved (it cannot be sent again) and
        // after the field clears, the button is Stop until the reply registers.
        XCTAssertEqual(self.role(draft: true, sentJustNow: true), .stop)
        XCTAssertEqual(self.role(sentJustNow: true), .stop)
        XCTAssertEqual(self.role(sentJustNow: true, talk: false), .stop)
        XCTAssertEqual(self.role(reply: true, sentJustNow: true), .stop)
        // A new message typed in that window can be sent, like during a running reply.
        XCTAssertEqual(self.role(followUp: true, sentJustNow: true), .send)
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
        XCTAssertEqual(self.role(followUp: true, blocking: true), .send)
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

    func testSendHintDuringAReplyReflectsWhetherTheDraftCanGoOut() {
        XCTAssertEqual(
            ChatComposerPrimaryAccessibility.send(isReplyRunning: true, isEnabled: false, sendKeepsReply: true).hint,
            "Clear your message to show Stop response.")
        XCTAssertEqual(
            ChatComposerPrimaryAccessibility.send(isReplyRunning: false, isEnabled: true, sendKeepsReply: true),
            .init(label: "Send message", value: "", hint: ""))
        XCTAssertEqual(
            ChatComposerPrimaryAccessibility.send(isReplyRunning: true, isEnabled: true, sendKeepsReply: true).hint,
            "Sends without stopping the reply. Clear your message to show Stop response.")
        // Interrupt mode stops the reply on send, so the hint would be false there.
        XCTAssertEqual(
            ChatComposerPrimaryAccessibility.send(isReplyRunning: true, isEnabled: true, sendKeepsReply: false).hint,
            "")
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
