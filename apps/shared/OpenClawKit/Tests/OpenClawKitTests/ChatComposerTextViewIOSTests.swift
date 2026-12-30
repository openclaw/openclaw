#if os(iOS)
import OpenClawKit
import SwiftUI
import Testing
import UIKit
import UniformTypeIdentifiers
@testable import OpenClawChatUI

@MainActor
struct ChatComposerTextViewIOSTests {
    private func installInputRouter(
        on textView: ChatComposerUITextView) -> ChatComposerTextViewIOS.Coordinator
    {
        let coordinator = ChatComposerTextViewIOS.Coordinator(.init(
            text: .constant(""),
            focusRequested: false,
            isEnabled: true,
            minHeight: 0,
            maxHeight: 120,
            onFocusChange: { _ in },
            onHistoryUp: { _ in false },
            onHistoryDown: { false },
            onPasteImageAttachment: nil))
        textView.inputRouter = coordinator
        return coordinator
    }

    @Test func `configured composer uses native multiline input`() {
        let textView = ChatComposerTextViewIOSFactory.makeConfiguredTextView()

        #expect(textView.isEditable)
        #expect(textView.isSelectable)
        #expect(!textView.allowsEditingTextAttributes)
        #expect(textView.returnKeyType == .default)
        #expect(textView.textContainerInset == .zero)
        #expect(textView.textContainer.lineFragmentPadding == 0)
        #expect(textView.accessibilityIdentifier == "chat-message-input")
    }

    @Test func `composer input is labelled with its placeholder`() async throws {
        let host = UIHostingController(rootView: ChatComposerTextViewIOS(
            text: .constant(""),
            placeholder: "Message OpenClaw",
            focusRequested: false,
            isEnabled: true,
            minHeight: 0,
            maxHeight: 120,
            onFocusChange: { _ in },
            onHistoryUp: { _ in false },
            onHistoryDown: { false },
            onPasteImageAttachment: nil))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 400))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        for _ in 0..<500 where Self.input(in: host.view)?.accessibilityLabel != "Message OpenClaw" {
            try await Task.sleep(for: .milliseconds(10))
            window.layoutIfNeeded()
        }

        #expect(try #require(Self.input(in: host.view)).accessibilityLabel == "Message OpenClaw")
    }

    @Test func `the empty message field announces its prompt once`() async throws {
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: SilentTransport())
        defer { viewModel.detachTransport() }
        let composer = OpenClawChatComposer(
            viewModel: viewModel,
            style: .standard,
            showsSessionSwitcher: false,
            userAccent: nil,
            composerChrome: .clean,
            isComposerEnabled: true,
            isAttachmentInputEnabled: true,
            messagePlaceholder: "Message main",
            talkControl: nil,
            dictationControl: nil,
            voiceNoteControl: nil)

        let labels = try await Self.spokenLabels(in: composer, awaiting: "Message main")

        #expect(labels.filter { $0 == "Message main" }.count == 1, "\(labels)")
    }

    @Test func `a listening composer says so apart from the field name`() async throws {
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: SilentTransport())
        defer { viewModel.detachTransport() }
        let composer = OpenClawChatComposer(
            viewModel: viewModel,
            style: .standard,
            showsSessionSwitcher: false,
            userAccent: nil,
            composerChrome: .clean,
            isComposerEnabled: true,
            isAttachmentInputEnabled: true,
            messagePlaceholder: "Message main",
            talkControl: nil,
            dictationControl: OpenClawChatDictationControl(
                phase: .listening,
                isAvailable: true,
                partialTranscript: "",
                level: 0,
                start: { nil },
                finish: {},
                cancel: {}),
            voiceNoteControl: nil)

        let labels = try await Self.spokenLabels(in: composer, awaiting: "Listening…")

        #expect(labels.filter { $0 == "Listening…" }.count == 1, "\(labels)")
        #expect(labels.filter { $0 == "Message main" }.count == 1, "\(labels)")
    }

    @Test func `the question editor keeps its prompt as its name`() async throws {
        let composer = OpenClawChatQuestionComposer(
            text: .constant(""),
            placeholder: "Type your answer",
            canSend: false,
            send: {})

        let labels = try await Self.spokenLabels(in: composer, awaiting: "Type your answer")

        #expect(labels.filter { $0 == "Type your answer" }.count == 1, "\(labels)")
    }

    private static func spokenLabels(in view: some View, awaiting label: String) async throws -> [String] {
        // SwiftUI builds its accessibility tree only while an assistive or automation client is active.
        let library = try #require(dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW))
        let symbol = try #require(dlsym(library, "_AXSSetAutomationEnabled"))
        let setAutomation = unsafeBitCast(symbol, to: (@convention(c) (Int32) -> Void).self)
        setAutomation(1)
        defer { setAutomation(0) }
        let host = UIHostingController(rootView: view)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 400))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        var labels: [String] = []
        for _ in 0..<200 {
            labels = Self.spokenLabels(of: window)
            if labels.contains(label) { break }
            try await Task.sleep(for: .milliseconds(10))
            window.layoutIfNeeded()
        }
        return labels
    }

    private static func spokenLabels(of element: NSObject) -> [String] {
        if element.accessibilityElementsHidden || (element as? UIView)?.isHidden == true { return [] }
        if element.isAccessibilityElement || element is ChatComposerUITextView { return element.accessibilityLabel.map { [$0] } ?? [] }
        let children = element.accessibilityElements?.compactMap { $0 as? NSObject }
            ?? (element as? UIView)?.subviews ?? []
        return children.flatMap { Self.spokenLabels(of: $0) }
    }

    private static func input(in view: UIView) -> ChatComposerUITextView? {
        if let input = view as? ChatComposerUITextView { return input }
        return view.subviews.lazy.compactMap { Self.input(in: $0) }.first
    }

    @Test func `stable interaction skips dispatch and changed interaction still settles`() async {
        let textView = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        let coordinator = self.installInputRouter(on: textView)

        coordinator.scheduleInteractionUpdate(textView)
        textView.isSelectable = false
        await withCheckedContinuation { continuation in
            DispatchQueue.main.async { continuation.resume() }
        }
        #expect(!textView.isSelectable)

        coordinator.scheduleInteractionUpdate(textView)
        #expect(!textView.isSelectable)
        await withCheckedContinuation { continuation in
            DispatchQueue.main.async { continuation.resume() }
        }
        #expect(textView.isSelectable)
    }

    @Test func `draft changes tell the keyboard and skip an unchanged draft`() {
        let textView = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        let keyboard = RecordingInputDelegate()
        textView.text = "Check the ten"
        textView.inputDelegate = keyboard

        textView.applyDraftText("Check the ten")
        #expect(keyboard.events.isEmpty)

        textView.applyDraftText("")
        #expect(textView.text.isEmpty)
        #expect(textView.markedTextRange == nil)
        #expect(keyboard.events == ["textWillChange", "textDidChange"])
    }

    @Test func `a draft change ends composition first`() {
        let textView = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        textView.text = "ol"
        textView.selectedRange = NSRange(location: 2, length: 0)
        textView.setMarkedText("á", selectedRange: NSRange(location: 1, length: 0))
        #expect(textView.markedTextRange != nil)

        textView.applyDraftText("")

        #expect(textView.markedTextRange == nil)
        #expect(textView.text.isEmpty)
    }

    @Test func `dictated words follow the draft in the secondary color until they land`() {
        let textView = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        textView.applyDraftText("Repotted it.", provisional: "What plant is this")
        #expect(textView.text == "Repotted it. What plant is this")
        let dictated = textView.attributedText.attribute(.foregroundColor, at: 14, effectiveRange: nil) as? UIColor
        #expect(dictated == OpenClawIOSBrand.secondaryText)
        let draft = textView.attributedText.attribute(.foregroundColor, at: 0, effectiveRange: nil) as? UIColor
        #expect(draft == .label)

        // The finished words arrive in the draft and the field is plain text again.
        textView.applyDraftText("Repotted it. What plant is this?")
        #expect(textView.text == "Repotted it. What plant is this?")
        let landed = textView.attributedText.attribute(.foregroundColor, at: 14, effectiveRange: nil) as? UIColor
        #expect(landed == .label)
        #expect(textView.typingAttributes[.foregroundColor] as? UIColor == .label)
    }

    @Test func `dictation into an empty field shows only the words`() {
        #expect(ChatComposerUITextView.joined(draft: "", dictation: "Hello") == "Hello")
        #expect(ChatComposerUITextView.joined(draft: "Hi ", dictation: "there") == "Hi there")
        #expect(ChatComposerUITextView.joined(draft: "Hi", dictation: "there") == "Hi there")
    }

    @Test func `typing waits while dictated words are showing`() {
        let textView = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        let coordinator = ChatComposerTextViewIOS.Coordinator(.init(
            text: .constant(""),
            provisionalText: "What plant",
            focusRequested: false,
            isEnabled: true,
            minHeight: 0,
            maxHeight: 120,
            onFocusChange: { _ in },
            onHistoryUp: { _ in false },
            onHistoryDown: { false },
            onPasteImageAttachment: nil))
        #expect(!coordinator.textView(
            textView,
            shouldChangeTextIn: NSRange(location: 0, length: 0),
            replacementText: "a"))
        coordinator.parent.provisionalText = ""
        #expect(coordinator.textView(
            textView,
            shouldChangeTextIn: NSRange(location: 0, length: 0),
            replacementText: "a"))
    }

    @Test func `dictation bars stay shorter than the glyphs beside them`() {
        #expect(ChatDictationWaveformRenderer.barHeight(level: 1, serial: 0) <= ChatDictationFooterMetrics.barMaxHeight)
        #expect(ChatDictationWaveformRenderer.barHeight(level: 0, serial: 3) == ChatDictationFooterMetrics.barWidth)
    }

    @Test func `return insertion respects caret and selection`() {
        let textView = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        textView.text = "firstsecond"
        textView.selectedRange = NSRange(location: 5, length: 0)

        textView.insertText("\n")

        #expect(textView.text == "first\nsecond")
        #expect(textView.selectedRange == NSRange(location: 6, length: 0))

        textView.selectedRange = NSRange(location: 0, length: 5)
        textView.insertText("\n")

        #expect(textView.text == "\n\nsecond")
        #expect(textView.selectedRange == NSRange(location: 1, length: 0))
    }

    @Test func `physical arrow keys route through the focused editor`() {
        let textView = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        let coordinator = self.installInputRouter(on: textView)
        defer { withExtendedLifetime(coordinator) {} }
        var upContexts: [Bool] = []
        var downCalls = 0
        coordinator.parent.onHistoryUp = { caretOnFirstLine in
            upContexts.append(caretOnFirstLine)
            return true
        }
        coordinator.parent.onHistoryDown = {
            downCalls += 1
            return true
        }
        textView.text = "first\nsecond"

        textView.selectedRange = NSRange(location: 2, length: 0)
        #expect(textView.handleHardwareKey(.keyboardUpArrow, modifierFlags: []))

        textView.selectedRange = NSRange(location: 8, length: 0)
        #expect(textView.handleHardwareKey(.keyboardUpArrow, modifierFlags: []))
        #expect(textView.handleHardwareKey(.keyboardDownArrow, modifierFlags: []))

        #expect(upContexts == [true, false])
        #expect(downCalls == 1)
        for modifiers in [UIKeyModifierFlags.shift, .control, .alternate, .command] {
            #expect(!textView.handleHardwareKey(.keyboardUpArrow, modifierFlags: modifiers))
            #expect(!textView.handleHardwareKey(.keyboardDownArrow, modifierFlags: modifiers))
        }
        #expect(upContexts == [true, false])
        #expect(downCalls == 1)
        #expect(textView.handleHardwareKey(.keyboardUpArrow, modifierFlags: .alphaShift))
        #expect(!textView.handleHardwareKey(.keyboardReturnOrEnter, modifierFlags: []))

        coordinator.parent.onHistoryUp = { _ in false }
        coordinator.parent.onHistoryDown = { false }
        #expect(!textView.handleHardwareKey(.keyboardUpArrow, modifierFlags: []))
        #expect(!textView.handleHardwareKey(.keyboardDownArrow, modifierFlags: []))
    }

    @Test(arguments: [UIKeyboardHIDUsage.keyboardUpArrow, .keyboardDownArrow], [false, true])
    func `arrow keys preserve editor state and active recall`(
        keyCode: UIKeyboardHIDUsage,
        hasMarkedText: Bool) throws
    {
        let textView = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        let coordinator = self.installInputRouter(on: textView)
        defer { withExtendedLifetime(coordinator) {} }
        let draft = "  working draft\nstill editing  "
        var history = ChatInputHistory()
        history.record("older")
        history.record("ka newer")
        let recalled = history.previous(draft: draft)
        textView.text = try #require(recalled)
        try #require(history.cursor == 0)

        var upCalls = 0
        var downCalls = 0
        coordinator.parent.onHistoryUp = { _ in
            upCalls += 1
            guard let recalled = history.previous(draft: textView.text) else { return false }
            textView.text = recalled
            return true
        }
        coordinator.parent.onHistoryDown = {
            downCalls += 1
            guard let recalled = history.next() else { return false }
            textView.text = recalled
            return true
        }

        textView.selectedRange = NSRange(location: 0, length: 2)
        if hasMarkedText {
            textView.setMarkedText("ka", selectedRange: NSRange(location: 2, length: 0))
            let markedRange = try #require(textView.markedTextRange)
            try #require(textView.selectedRange.length == 0)
            try #require(textView.offset(from: textView.beginningOfDocument, to: markedRange.start) == 0)
            try #require(textView.offset(from: markedRange.start, to: markedRange.end) == 2)
            try #require(textView.text(in: markedRange) == "ka")
        } else {
            try #require(textView.markedTextRange == nil)
            try #require(textView.selectedRange == NSRange(location: 0, length: 2))
        }

        let textBefore = textView.text
        let selectionBefore = textView.selectedRange
        let historyBefore = history
        #expect(!textView.handleHardwareKey(keyCode, modifierFlags: []))
        #expect(upCalls == 0)
        #expect(downCalls == 0)
        #expect(textView.text == textBefore)
        #expect(textView.selectedRange == selectionBefore)
        #expect(history == historyBefore)
        if hasMarkedText {
            let markedRange = try #require(textView.markedTextRange)
            #expect(textView.offset(from: textView.beginningOfDocument, to: markedRange.start) == 0)
            #expect(textView.offset(from: markedRange.start, to: markedRange.end) == 2)
            #expect(textView.text(in: markedRange) == "ka")
            textView.unmarkText()
        } else {
            textView.selectedRange = NSRange(location: 0, length: 0)
        }
        try #require(textView.markedTextRange == nil)
        try #require(textView.selectedRange.length == 0)

        #expect(textView.handleHardwareKey(.keyboardUpArrow, modifierFlags: []))
        #expect(textView.text == "older")
        #expect(textView.handleHardwareKey(.keyboardDownArrow, modifierFlags: []))
        #expect(textView.text == "ka newer")
        #expect(textView.handleHardwareKey(.keyboardDownArrow, modifierFlags: []))
        #expect(textView.text == draft)
        #expect(!history.isRecalling)
        #expect(history.stashedDraft == nil)
        #expect(upCalls == 1)
        #expect(downCalls == 2)
    }

    @Test
    func `The installed router uses the current parent for history and image paste`() throws {
        let textView = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        let coordinator = self.installInputRouter(on: textView)
        defer { withExtendedLifetime(coordinator) {} }
        let pasteboard = try #require(UIPasteboard.withUniqueName())
        defer { UIPasteboard.remove(withName: pasteboard.name) }
        let png = try #require(UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).image { _ in }.pngData())
        pasteboard.setData(png, forPasteboardType: UTType.png.identifier)

        var routes: [String] = []
        coordinator.parent.onHistoryUp = { _ in
            routes.append("old up")
            return true
        }
        coordinator.parent.onPasteImageAttachment = { _, _, _ in routes.append("old paste") }
        var destination = coordinator.parent
        destination.onHistoryUp = { _ in
            routes.append("new up")
            return true
        }
        destination.onHistoryDown = {
            routes.append("new down")
            return true
        }
        destination.onPasteImageAttachment = nil
        coordinator.parent = destination

        #expect(textView.handleHardwareKey(.keyboardUpArrow, modifierFlags: []))
        #expect(textView.handleHardwareKey(.keyboardDownArrow, modifierFlags: []))
        #expect(!textView.pasteImageAttachments(from: pasteboard))
        coordinator.parent.onPasteImageAttachment = { _, _, _ in routes.append("new paste") }
        #expect(textView.pasteImageAttachments(from: pasteboard))
        #expect(routes == ["new up", "new down", "new paste"])
    }

    @Test func `pasted images become attachments and text falls through`() throws {
        // A private pasteboard avoids the iOS paste prompt that reading the general one triggers.
        let pasteboard = try #require(UIPasteboard.withUniqueName())
        defer { UIPasteboard.remove(withName: pasteboard.name) }
        let png = try #require(UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).image { _ in }.pngData())
        let textView = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        let coordinator = self.installInputRouter(on: textView)
        defer { withExtendedLifetime(coordinator) {} }
        var pasted: [ChatComposerPasteSupport.ImageAttachment] = []
        coordinator.parent.onPasteImageAttachment = { pasted.append(($0, $1, $2)) }

        pasteboard.setData(png, forPasteboardType: UTType.png.identifier)
        #expect(textView.pasteImageAttachments(from: pasteboard))
        #expect(pasted.map(\.fileName) == ["pasted-image-1.png"])
        #expect(pasted.map(\.mimeType) == ["image/png"])
        #expect(pasted.first?.data == png)

        // Photos and screenshots may land as a UIImage rather than raw PNG bytes.
        pasted = []
        pasteboard.image = UIImage(data: png)
        #expect(textView.pasteImageAttachments(from: pasteboard))
        #expect(pasted.count == 1)

        pasted = []
        pasteboard.string = "plain text"
        #expect(!textView.pasteImageAttachments(from: pasteboard))

        // Upload transcoding cannot decode SVG, so a vector-first item uses its bitmap representation.
        let provider = NSItemProvider()
        for (type, data) in [(UTType.svg, Data("<svg xmlns=\"http://www.w3.org/2000/svg\"/>".utf8)), (.png, png)] {
            provider.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { completion in
                completion(data, nil)
                return nil
            }
        }
        pasteboard.itemProviders = [provider]
        #expect(pasteboard.types(forItemSet: IndexSet(integer: 0))?.first?.first == UTType.svg.identifier)
        #expect(textView.pasteImageAttachments(from: pasteboard))
        #expect(pasted.map(\.mimeType) == ["image/png"])

        pasted = []
        pasteboard.image = UIImage(data: png)
        coordinator.parent.onPasteImageAttachment = nil
        #expect(!textView.pasteImageAttachments(from: pasteboard))
        #expect(pasted.isEmpty)
    }
}

private struct SilentTransport: OpenClawChatTransport {
    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        OpenClawChatHistoryPayload(sessionKey: sessionKey, sessionId: nil, messages: [], thinkingLevel: "off")
    }

    func sendMessage(
        sessionKey _: String,
        message _: String,
        thinking _: String,
        idempotencyKey: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        OpenClawChatSendResponse(runId: idempotencyKey, status: "started")
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        true
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        AsyncStream { $0.finish() }
    }
}

@MainActor
private final class RecordingInputDelegate: NSObject, UITextInputDelegate {
    var events: [String] = []
    func selectionWillChange(_: (any UITextInput)?) {}
    func selectionDidChange(_: (any UITextInput)?) {}
    func textWillChange(_: (any UITextInput)?) {
        self.events.append("textWillChange")
    }

    func conversationContext(_: UIConversationContext?, didChange _: (any UITextInput)?) {}

    func textDidChange(_: (any UITextInput)?) {
        self.events.append("textDidChange")
    }
}
#endif
