#if os(iOS)
import SwiftUI
import UIKit

@MainActor
struct ChatSelectableTextSheet: View {
    let text: String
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
            ChatSelectableTextView(text: self.text)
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

    func makeUIView(context: Context) -> UITextView {
        let textView = ChatSelectableTextViewFactory.makeConfiguredTextView()
        textView.text = self.text
        return textView
    }

    func updateUIView(_ textView: UITextView, context: Context) {
        if textView.text != self.text {
            textView.text = self.text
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
