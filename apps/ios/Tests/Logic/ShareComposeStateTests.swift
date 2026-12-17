import Foundation
import OpenClawKit
import Testing

struct ShareComposeStateTests {
    @Test func `accepts explicit admission without waiting for a completed agent run`() throws {
        try ShareSendAdmissionError.requireAccepted(Data(
            #"{"ok":true,"event":"agent.request","handled":true,"reason":"accepted"}"#.utf8))
    }

    @Test(arguments: ["message_too_large", "invalid_attachments", "session_missing"])
    func `rejects ignored requests instead of reporting sent`(reason: String) {
        let data = Data(#"{"ok":true,"event":"agent.request","handled":false,"reason":"\#(reason)"}"#.utf8)
        #expect(throws: ShareSendAdmissionError.rejected(reason)) {
            try ShareSendAdmissionError.requireAccepted(data)
        }
    }

    @Test(arguments: [
        #"{"ok":true}"#,
        #"{"ok":true,"event":"unrelated","handled":true}"#,
        "not json",
    ])
    func `keeps older or unknown gateway acknowledgements unconfirmed`(json: String) {
        #expect(throws: ShareSendAdmissionError.unconfirmed) {
            try ShareSendAdmissionError.requireAccepted(Data(json.utf8))
        }
    }

    @Test(arguments: ["AUTH_TOKEN_MISMATCH", "AUTH_DEVICE_TOKEN_MISMATCH"])
    func `rejected sharing access explains the supported recovery`(code: String) {
        let error = GatewayConnectAuthError(
            message: "unauthorized: gateway token mismatch",
            detailCode: code,
            canRetryWithDeviceToken: false)
        let text = shareFailureDescription(error)
        #expect(text.contains("Settings > Gateway"))
        #expect(text.contains("full-access setup code"))
        #expect(!text.contains("token mismatch"))
    }

    @Test func `other connect failures keep the Gateway reason`() {
        let error = GatewayConnectAuthError(
            message: "too many attempts",
            detailCode: "AUTH_RATE_LIMITED",
            canRetryWithDeviceToken: false)
        #expect(shareFailureDescription(error) == "too many attempts")
    }

    @Test func `locks send and editing while the draft is being prepared`() {
        let controls = ShareComposeControlState.resolve(status: .preparing, hasDraftText: false)
        #expect(controls == ShareComposeControlState(isSendEnabled: false, isCancelEnabled: true, isEditable: false))
    }

    @Test func `enables send only when the ready draft has text`() {
        #expect(ShareComposeControlState.resolve(status: .ready, hasDraftText: true).isSendEnabled)
        #expect(!ShareComposeControlState.resolve(status: .ready, hasDraftText: false).isSendEnabled)
    }

    @Test(arguments: [ShareComposeStatus.sending, .sent])
    func `locks every control while sending and after success`(_ status: ShareComposeStatus) {
        let controls = ShareComposeControlState.resolve(status: status, hasDraftText: true)
        #expect(controls == ShareComposeControlState(
            isSendEnabled: false,
            isCancelEnabled: false,
            isEditable: false))
    }

    @Test func `recovers send and editing after a failure`() {
        let controls = ShareComposeControlState.resolve(status: .failed("offline"), hasDraftText: true)
        #expect(controls == ShareComposeControlState(isSendEnabled: true, isCancelEnabled: true, isEditable: true))
    }

    @Test func `keeps send blocked when an attachment cannot be prepared`() {
        let controls = ShareComposeControlState.resolve(status: .blocked("invalid image"), hasDraftText: true)
        #expect(controls == ShareComposeControlState(isSendEnabled: false, isCancelEnabled: true, isEditable: true))
    }
}
