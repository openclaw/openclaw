#if os(iOS)
import ImageIO
import OpenClawKit
import SwiftUI
import UIKit
import UniformTypeIdentifiers

@MainActor
struct ChatComposerTextViewIOS: UIViewRepresentable {
    @Environment(\.isEnabled) private var effectiveEnvironmentEnabled
    @Binding var text: String
    var mentionPicks: [ChatMentionPick] = []
    var onMentionEdit: ((String, [ChatMentionPick]) -> Void)?
    /// The selection in the draft; nil after the app replaced the text, which puts the cursor at its end.
    var selection: NSRange?
    var onSelectionChange: ((NSRange) -> Void)?
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openClawChatUserAccent) private var userAccent
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    /// Dictated words not yet in the draft. They follow it in a secondary color; typing waits until they land.
    var provisionalText: String = ""
    var focusRequested: Bool
    var isEnabled: Bool
    var minHeight: CGFloat
    var maxHeight: CGFloat
    var onFocusChange: (UITextView?) -> Void
    var panels: ChatComposerPanelController?
    var onHistoryUp: (Bool) -> Bool
    var onHistoryDown: () -> Bool
    /// Nil leaves paste entirely to UIKit.
    var onPasteImageAttachment: ((_ data: Data, _ fileName: String, _ mimeType: String) -> Void)?

    private var interactionEnabled: Bool {
        self.isEnabled && self.effectiveEnvironmentEnabled
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIView(context: Context) -> ChatComposerUITextView {
        let textView = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        textView.delegate = context.coordinator
        textView.applyDraftText(
            self.text,
            picks: self.mentionPicks,
            dark: self.colorScheme == .dark,
            accent: self.userAccent)
        textView.inputRouter = context.coordinator
        return textView
    }

    func updateUIView(_ textView: ChatComposerUITextView, context: Context) {
        let previous = context.coordinator.parent
        let restyle = !self.mentionPicks.isEmpty && (previous.colorScheme != self.colorScheme ||
            previous.dynamicTypeSize != self.dynamicTypeSize || previous.userAccent != self.userAccent)
        self.panels?.editor = textView
        context.coordinator.parent = self
        context.coordinator.scheduleInteractionUpdate(textView)

        // Publishing native input can re-enter SwiftUI with the previous rendered value.
        guard !context.coordinator.isReportingTextChange else { return }
        let isEcho = context.coordinator.lastReportedText == self.text
        let provisionalChanged = context.coordinator.lastProvisionalText != self.provisionalText
        if textView.isFirstResponder, isEcho, !provisionalChanged, !restyle,
           self.mentionPicks == context.coordinator.lastReportedPicks
        {
            return
        }

        context.coordinator.isProgrammaticUpdate = true
        textView.applyDraftText(
            self.text,
            provisional: self.provisionalText,
            picks: self.mentionPicks,
            dark: self.colorScheme == .dark,
            accent: self.userAccent,
            restyle: restyle)
        if let selection = self.selection, self.provisionalText.isEmpty {
            textView.selectDraft(selection)
        }
        context.coordinator.lastReportedPicks = self.mentionPicks
        context.coordinator.isProgrammaticUpdate = false
        context.coordinator.lastReportedText = self.text
        context.coordinator.lastProvisionalText = self.provisionalText
    }

    func sizeThatFits(
        _ proposal: ProposedViewSize,
        uiView: ChatComposerUITextView,
        context _: Context) -> CGSize?
    {
        guard let width = proposal.width else { return nil }
        let fitting = uiView.sizeThatFits(
            CGSize(width: width, height: CGFloat.greatestFiniteMagnitude))
        return CGSize(
            width: width,
            height: min(max(fitting.height, self.minHeight), self.maxHeight))
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ChatComposerTextViewIOS
        var isProgrammaticUpdate = false
        private(set) var isReportingTextChange = false
        var lastReportedText: String?
        var lastReportedPicks: [ChatMentionPick] = []
        var lastProvisionalText = ""
        private var interactionUpdateScheduled = false

        init(_ parent: ChatComposerTextViewIOS) {
            self.parent = parent
        }

        func scheduleInteractionUpdate(_ textView: ChatComposerUITextView) {
            guard !self.interactionUpdateScheduled else { return }
            let isEnabled = self.parent.interactionEnabled
            let isFocused = textView.isFirstResponder
            guard textView.isEditable != isEnabled || textView.isSelectable != isEnabled ||
                (!isEnabled && isFocused) || (isEnabled && self.parent.focusRequested && !isFocused)
            else { return }
            self.interactionUpdateScheduled = true
            // Disabling a focused UITextView synchronously resigns first responder.
            // Inside updateUIView that re-enters SwiftUI's responder graph and can
            // spin in AttributeGraph. Apply UIKit state after the graph update,
            // reading the latest parent so a queued disable cannot outlive recovery.
            DispatchQueue.main.async { [weak self, weak textView] in
                guard let self else { return }
                self.interactionUpdateScheduled = false
                guard let textView else { return }
                let isEnabled = self.parent.interactionEnabled
                if textView.isEditable != isEnabled {
                    textView.isEditable = isEnabled
                }
                if textView.isSelectable != isEnabled {
                    textView.isSelectable = isEnabled
                }
                // UIKit owns user-initiated focus; false is not a blur request.
                if self.parent.focusRequested, isEnabled,
                   !textView.isFirstResponder
                {
                    textView.becomeFirstResponder()
                } else if !isEnabled, textView.isFirstResponder {
                    textView.resignFirstResponder()
                }
            }
        }

        func textViewShouldBeginEditing(_ textView: UITextView) -> Bool {
            self.parent.interactionEnabled
        }

        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            // The field shows words that are not in the draft yet; an edit now would mix the two.
            self.parent.interactionEnabled && self.parent.provisionalText.isEmpty
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            self.parent.onFocusChange(textView)
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            self.parent.onFocusChange(nil)
        }

        func textViewDidChange(_ textView: UITextView) {
            guard !self.isProgrammaticUpdate, textView.isFirstResponder else { return }
            self.isReportingTextChange = true
            defer { self.isReportingTextChange = false }
            if let edit = self.parent.onMentionEdit,
               !self.lastReportedPicks.isEmpty || textView.text.contains("\u{FFFC}")
            {
                let draft = textView.validatedMentionDraft()
                self.lastReportedText = draft.text
                self.lastReportedPicks = draft.picks
                edit(draft.text, draft.picks)
            } else {
                self.lastReportedText = textView.text
                self.parent.text = textView.text
            }
            self.parent.onSelectionChange?(textView.draftSelection)
            textView.invalidateIntrinsicContentSize()
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            guard !self.isProgrammaticUpdate, !self.isReportingTextChange, textView.isFirstResponder else { return }
            self.isReportingTextChange = true
            defer { self.isReportingTextChange = false }
            self.parent.onSelectionChange?(textView.draftSelection)
        }
    }
}

@MainActor
extension UITextView {
    /// The selection counted in the draft, where a picked person is "@Name" instead of one chip.
    var draftSelection: NSRange {
        func offset(_ location: Int) -> Int {
            let before = NSRange(location: 0, length: location)
            return self.textStorage.attributedSubstring(from: before).mentionDraft().text.utf16.count
        }
        let start = offset(self.selectedRange.location)
        return NSRange(location: start, length: offset(NSMaxRange(self.selectedRange)) - start)
    }

    func selectDraft(_ selection: NSRange) {
        let picks = self.textStorage.mentionDraft().picks
        func location(_ offset: Int) -> Int {
            let chips = picks.filter { $0.start < offset }
            return min(chips.reduce(offset) { max($0 - $1.token.utf16.count + 1, 0) }, self.textStorage.length)
        }
        let start = location(selection.location)
        self.selectedRange = NSRange(location: start, length: location(NSMaxRange(selection)) - start)
    }

    func validatedMentionDraft() -> (text: String, picks: [ChatMentionPick]) {
        let draft = self.textStorage.mentionDraft()
        let mentions = ChatMentionPick.mentions(in: draft.text, picks: draft.picks)
        guard mentions.count != draft.picks.count else { return draft }
        let starts = Set(mentions.map(\.start))
        let picks = draft.picks.filter { starts.contains($0.start) }
        // Replacing text now would end an input method's composition; its commit reports again.
        guard self.markedTextRange == nil else { return (draft.text, picks) }
        var removedUnits = 0
        var selection = self.selectedRange
        for pick in draft.picks {
            let location = pick.start - removedUnits
            let extra = pick.token.utf16.count - 1
            if starts.contains(pick.start) {
                removedUnits += extra
                continue
            }
            let plain = NSAttributedString(string: pick.token, attributes: self.typingAttributes)
            self.textStorage.replaceCharacters(in: NSRange(location: location, length: 1), with: plain)
            if location < selection.location {
                selection.location += extra
            } else if location < NSMaxRange(selection) {
                selection.length += extra
            }
        }
        self.selectedRange = selection
        return (draft.text, picks)
    }
}

@MainActor
final class ChatComposerUITextView: UITextView {
    /// SwiftUI owns the coordinator and refreshes its parent before UIKit routes input.
    weak var inputRouter: ChatComposerTextViewIOS.Coordinator?

    override func layoutSubviews() {
        super.layoutSubviews()
        // UIKit has no public correction-decoration style. Match only the observed text canvas
        // hierarchy; a changed hierarchy should bring back the underline, not hide other content.
        // Changing only the layer's opacity preserves hit testing and UIKit's correction state.
        for container in self.subviews where NSStringFromClass(type(of: container)) == "_UITextContainerView" {
            for canvas in container.subviews where NSStringFromClass(type(of: canvas)) == "_UITextLayoutCanvasView" {
                for overlay in canvas.subviews where type(of: overlay) == UIView.self {
                    for mark in overlay.subviews where NSStringFromClass(type(of: mark)) == "_UITextUnderlineView" {
                        // The same container also owns UIKit's range/revert highlight. Leave it alone.
                        for rule in mark.subviews where type(of: rule) == UIView.self && rule.subviews.isEmpty {
                            let size = rule.bounds.size
                            if size.height > 0, size.height <= 2, size.width > size.height,
                               rule.layer.backgroundColor != nil, rule.layer.opacity != 0
                            {
                                rule.layer.opacity = 0
                            }
                        }
                    }
                }
            }
        }
    }

    /// The one way app code changes the field's text (send, draft restore, skill, slash, dictation).
    /// The keyboard keeps autocorrection and marked-text state for the words it saw; a change it is not
    /// told about strands that state, and its tinted correction underline stays with no word under it.
    /// So end composition, then tell the input delegate around the change, as UITextInput asks for edits
    /// the text system did not make. Unlike `reloadInputViews()` or a resign, this keeps the keyboard up.
    ///
    /// `provisional` is dictation still being recognized: shown after the draft in the secondary text color,
    /// joined the way the finished words will be, and never part of the draft.
    func applyDraftText(
        _ text: String,
        provisional: String = "",
        picks: [ChatMentionPick] = [],
        dark: Bool = false,
        accent: Color? = nil,
        restyle: Bool = false)
    {
        let shown = provisional.isEmpty ? text : Self.joined(draft: text, dictation: provisional)
        let selection = self.selectedRange
        if !restyle, self.isShowingProvisional == !provisional.isEmpty {
            if picks.isEmpty, self.text == shown {
                return
            }
            if !picks.isEmpty, self.textStorage.mentionDraft() == (shown, picks) {
                return
            }
        }
        if self.markedTextRange != nil {
            self.unmarkText()
        }
        self.inputDelegate?.textWillChange(self)
        if !provisional.isEmpty || !picks.isEmpty {
            let draftAttributes = self.draftAttributes
            let attributed = NSMutableAttributedString(
                string: String(shown.prefix(text.count)),
                attributes: draftAttributes)
            var dictationAttributes = draftAttributes
            dictationAttributes[.foregroundColor] = OpenClawIOSBrand.secondaryText
            attributed.append(NSAttributedString(
                string: String(shown.dropFirst(text.count)),
                attributes: dictationAttributes))
            for pick in picks.reversed() {
                let range = NSRange(location: pick.start, length: pick.token.utf16.count)
                guard NSMaxRange(range) <= attributed.length,
                      attributed.attributedSubstring(from: range).string.utf16.elementsEqual(pick.token.utf16)
                else { continue }
                let attachment = ChatMentionAttachment(
                    pick: pick,
                    font: OpenClawChatTypography.bodyUIFont,
                    dark: dark,
                    accent: accent)
                attributed.replaceCharacters(in: range, with: NSAttributedString(attachment: attachment))
            }
            self.attributedText = attributed
            self.typingAttributes = draftAttributes
            self.isShowingProvisional = !provisional.isEmpty
        } else if self.isShowingProvisional {
            // Back to plain draft styling, so typing after dictation is not gray.
            self.attributedText = NSAttributedString(string: text, attributes: self.draftAttributes)
            self.typingAttributes = self.draftAttributes
            self.isShowingProvisional = false
        } else {
            self.text = text
        }
        if restyle, NSMaxRange(selection) <= self.textStorage.length {
            self.selectedRange = selection
        } else if self.isFirstResponder {
            self.selectedRange = NSRange(location: self.textStorage.length, length: 0)
        }
        self.inputDelegate?.textDidChange(self)
        self.invalidateIntrinsicContentSize()
    }

    private var isShowingProvisional = false

    private var draftAttributes: [NSAttributedString.Key: Any] {
        [
            .font: OpenClawChatTypography.bodyUIFont,
            .foregroundColor: UIColor.label,
        ]
    }

    /// Mirrors how finished dictation joins the draft (`appendDictationTranscript`).
    static func joined(draft: String, dictation: String) -> String {
        guard !draft.isEmpty else { return dictation }
        return draft + (draft.last?.isWhitespace == true ? "" : " ") + dictation
    }

    override var accessibilityTraits: UIAccessibilityTraits {
        // Preserve UIKit's dynamic keyboard-focus traits when exposing disabled input.
        get { self.isEditable ? super.accessibilityTraits : super.accessibilityTraits.union(.notEnabled) }
        set { super.accessibilityTraits = newValue }
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var unhandledPresses = presses
        for press in presses {
            guard let key = press.key else { continue }
            if self.handleHardwareKey(key.keyCode, modifierFlags: key.modifierFlags) {
                unhandledPresses.remove(press)
            }
        }
        guard !unhandledPresses.isEmpty else { return }
        super.pressesBegan(unhandledPresses, with: event)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        // UITextView offers Paste only for text; screenshots and copied photos are image-only.
        // `hasImages` inspects types without reading contents, so it does not trigger the paste prompt.
        if action == #selector(self.paste(_:)), self.isEditable, self.inputRouter?.parent.onPasteImageAttachment != nil,
           UIPasteboard.general.hasImages
        {
            return true
        }
        return super.canPerformAction(action, withSender: sender)
    }

    var selectedMentionText: String? {
        let selection = self.textStorage.attributedSubstring(from: self.selectedRange).mentionDraft()
        return selection.picks.isEmpty ? nil : selection.text
    }

    override func copy(_ sender: Any?) {
        guard let text = self.selectedMentionText else { return super.copy(sender) }
        UIPasteboard.general.string = text
    }

    override func cut(_ sender: Any?) {
        guard self.isEditable, let text = self.selectedMentionText else { return super.cut(sender) }
        UIPasteboard.general.string = text
        self.deleteBackward()
    }

    override func paste(_ sender: Any?) {
        if !self.pasteImageAttachments(from: UIPasteboard.general) {
            super.paste(sender)
        }
    }

    /// Internal so tests can use a private pasteboard instead of the general one.
    func pasteImageAttachments(from pasteboard: UIPasteboard) -> Bool {
        guard let onPasteImageAttachment = self.inputRouter?.parent.onPasteImageAttachment,
              pasteboard.hasImages
        else { return false }
        let attachments = ChatComposerPasteSupport.imageAttachments(from: pasteboard)
        for attachment in attachments {
            onPasteImageAttachment(attachment.data, attachment.fileName, attachment.mimeType)
        }
        return !attachments.isEmpty
    }

    /// Internal for focused responder-level keyboard routing coverage.
    func handleHardwareKey(
        _ keyCode: UIKeyboardHIDUsage,
        modifierFlags: UIKeyModifierFlags) -> Bool
    {
        let commandModifiers: UIKeyModifierFlags = [.shift, .control, .alternate, .command]
        // UIKit owns composition and selection even while history recall is active.
        guard modifierFlags.isDisjoint(with: commandModifiers),
              self.markedTextRange == nil,
              self.selectedRange.length == 0
        else { return false }
        switch keyCode {
        case .keyboardUpArrow:
            return self.inputRouter?.parent.onHistoryUp(self.caretOnFirstLine) == true
        case .keyboardDownArrow:
            return self.inputRouter?.parent.onHistoryDown() == true
        default:
            return false
        }
    }

    private var caretOnFirstLine: Bool {
        let location = min(max(self.selectedRange.location, 0), (self.text as NSString).length)
        let prefix = (self.text as NSString).substring(to: location)
        return !prefix.contains("\n") && !prefix.contains("\r")
    }
}

enum ChatComposerPasteSupport {
    typealias ImageAttachment = (data: Data, fileName: String, mimeType: String)

    /// Upload transcoding decodes with ImageIO, so skip image types it cannot read, such as SVG.
    static let decodableTypes = Set(CGImageSourceCopyTypeIdentifiers() as? [String] ?? [])

    /// Keeps each item's first decodable image representation, in the order the source app offered them.
    static func imageAttachments(from pasteboard: UIPasteboard) -> [ImageAttachment] {
        (0..<pasteboard.numberOfItems).compactMap { index in
            let itemSet = IndexSet(integer: index)
            for identifier in pasteboard.types(forItemSet: itemSet)?.first ?? [] {
                guard self.decodableTypes.contains(identifier), let type = UTType(identifier),
                      let mimeType = type.preferredMIMEType,
                      let data = pasteboard.data(forPasteboardType: identifier, inItemSet: itemSet)?.first,
                      !data.isEmpty
                else { continue }
                let fileExtension = type.preferredFilenameExtension ?? "img"
                let fileName = "\(OpenClawChatGeneratedAttachmentName.pasted(index: index)).\(fileExtension)"
                return (data: data, fileName: fileName, mimeType: mimeType)
            }
            return nil
        }
    }
}

enum ChatComposerTextViewIOSFactory {
    /// Internal for @testable import coverage of native multiline input defaults.
    @MainActor
    static func makeConfiguredTextView() -> ChatComposerUITextView {
        let textView = ChatComposerUITextView()
        textView.backgroundColor = .clear
        textView.font = OpenClawChatTypography.bodyUIFont
        textView.adjustsFontForContentSizeCategory = true
        textView.allowsEditingTextAttributes = false
        textView.isScrollEnabled = true
        textView.showsVerticalScrollIndicator = false
        textView.textContainerInset = .zero
        textView.textContainer.lineFragmentPadding = 0
        textView.returnKeyType = .default
        textView.accessibilityIdentifier = "chat-message-input"
        textView.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return textView
    }
}
#endif
