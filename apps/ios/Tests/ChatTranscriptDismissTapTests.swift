import Testing
import UIKit
@testable import OpenClawChatUI

@MainActor
struct ChatTranscriptDismissTapTests {
    private final class Touch: UITouch {
        private let target: UIView

        init(on target: UIView) {
            self.target = target
            super.init()
        }

        override var view: UIView? {
            self.target
        }
    }

    private func closesKeyboard(touching view: UIView) -> Bool {
        ChatTranscriptDismissTap.Coordinator()
            .gestureRecognizer(UITapGestureRecognizer(), shouldReceive: Touch(on: view))
    }

    @Test func `a tap inside a text input keeps the keyboard open`() {
        let secret = UITextField()
        secret.isSecureTextEntry = true
        let insideSecret = UIView()
        secret.addSubview(insideSecret)
        let editor = UITextView()
        let insideEditor = UIView()
        editor.addSubview(insideEditor)

        for view in [secret, insideSecret, editor, insideEditor] {
            #expect(!self.closesKeyboard(touching: view))
        }
    }

    @Test func `a tap on the conversation closes the keyboard`() {
        let transcript = UIView()
        let message = UITextView()
        message.isEditable = false
        transcript.addSubview(message)
        transcript.addSubview(UITextField())

        #expect(self.closesKeyboard(touching: transcript))
        #expect(self.closesKeyboard(touching: message))
    }
}
