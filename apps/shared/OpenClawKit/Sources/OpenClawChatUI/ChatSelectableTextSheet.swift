#if os(iOS)
import SwiftUI
import UIKit

enum ChatExcerptDestination {
    case currentChat, newChat
}

@MainActor
struct ChatSelectableTextSheet: View {
    let text: String
    let canStartNewChat: Bool
    let onSelect: ((String, ChatExcerptDestination) -> Void)?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var detents: Set<PresentationDetent> {
        guard !self.dynamicTypeSize.isAccessibilitySize, self.text.utf8.count <= 512 else { return [.large] }
        let bounds = (self.text as NSString).boundingRect(
            with: CGSize(width: 300, height: CGFloat.greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: OpenClawChatTypography.bodyUIFont],
            context: nil)
        return bounds.height <= 200 ? [.medium, .large] : [.large]
    }

    var body: some View {
        NavigationStack {
            ChatSelectableTextView(
                text: self.text,
                canStartNewChat: self.canStartNewChat,
                onSelect: self.onSelect)
                .navigationTitle("Select Text")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    OpenClawSheetCloseItem { self.dismiss() }
                }
        }
        .presentationDetents(self.detents)
    }
}

@MainActor
private struct ChatSelectableTextView: UIViewRepresentable {
    let text: String
    let canStartNewChat: Bool
    let onSelect: ((String, ChatExcerptDestination) -> Void)?

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> UITextView {
        let textView = ChatSelectableTextViewFactory.makeConfiguredTextView()
        textView.delegate = context.coordinator
        textView.text = self.text
        return textView
    }

    func updateUIView(_ textView: UITextView, context: Context) {
        context.coordinator.canStartNewChat = self.canStartNewChat
        context.coordinator.onSelect = self.onSelect
        if textView.text != self.text {
            textView.text = self.text
        }
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var canStartNewChat = true
        var onSelect: ((String, ChatExcerptDestination) -> Void)?

        func textView(
            _ textView: UITextView,
            editMenuForTextInRanges ranges: [NSValue],
            suggestedActions: [UIMenuElement]) -> UIMenu?
        {
            guard let onSelect, ranges.count == 1, let range = ranges.first?.rangeValue,
                  let span = Range(range, in: textView.text), !span.isEmpty else { return nil }
            let excerpt = String(textView.text[span])
            guard !excerpt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            let actions = [
                UIAction(title: String(localized: "Add to Chat")) { _ in onSelect(excerpt, .currentChat) },
                UIAction(
                    title: String(localized: "Ask in New Chat"),
                    attributes: self.canStartNewChat ? [] : .disabled)
                { _ in onSelect(excerpt, .newChat) },
            ]
            var children = suggestedActions
            let standardEdit = children.firstIndex { ($0 as? UIMenu)?.identifier == .standardEdit }
            children.insert(contentsOf: actions, at: standardEdit.map { $0 + 1 } ?? 0)
            return UIMenu(children: children)
        }
    }
}

enum ChatSelectableTextViewFactory {
    /// Internal for @testable coverage of the native selection defaults.
    @MainActor
    static func makeConfiguredTextView() -> UITextView {
        let textView = UITextView()
        textView.isEditable = false
        textView.isSelectable = true
        textView.isScrollEnabled = true
        if #available(iOS 26.0, *) {
            textView.topEdgeEffect.style = .soft
        }
        textView.alwaysBounceVertical = true
        textView.backgroundColor = .clear
        textView.textColor = .label
        textView.font = OpenClawChatTypography.bodyUIFont
        textView.adjustsFontForContentSizeCategory = true
        textView.textContainerInset = UIEdgeInsets(top: 16, left: 20, bottom: 16, right: 20)
        textView.accessibilityIdentifier = "chat-selectable-text"
        return textView
    }
}
#endif
