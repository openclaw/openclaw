#if os(iOS)
import SwiftUI
import UIKit

/// Both PR menus change the same device preference, never the underlying pull requests.
struct ChatPRHideActions: View {
    let id: String
    let linked: [ChatActivityPullRequest]
    let scope: String
    var didHide: () -> Void = {}

    var body: some View {
        Button { self.hide([self.id]) } label: { Label("Hide", systemImage: "eye.slash") }
        let hidden = ChatPRVisibility.shared.hidden(in: self.scope)
        let finished = self.linked.compactMap { pr -> String? in
            guard !hidden.contains(pr.id.lowercased()),
                  let state = pr.details?.state, state == "merged" || state == "closed" else { return nil }
            return pr.id
        }
        if finished.count >= 2 {
            Button { self.hide(finished) } label: { Label("Hide merged and closed", systemImage: "eye.slash") }
        }
    }

    private func hide(_ ids: [String]) {
        ChatPRVisibility.shared.setHidden(true, ids: ids, in: self.scope)
        self.didHide()
    }
}

struct ChatPRSheetActions: ViewModifier {
    let viewModel: OpenClawChatViewModel
    let id: String
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content.toolbar {
            let linked = self.viewModel.linkedPullRequests
            if let pr = linked.first(where: { $0.id == self.id }),
               let url = URL(string: pr.url)
            {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        ChatPRHideActions(id: pr.id, linked: linked, scope: self.viewModel.prVisibilityScope) {
                            self.dismiss()
                        }
                        Button { UIPasteboard.general.url = url } label: { Label("Copy link", systemImage: "link") }
                        ShareLink(item: url) { Label("Share…", systemImage: "square.and.arrow.up") }
                    } label: { Label("More actions", systemImage: "ellipsis").labelStyle(.iconOnly) }
                        .tint(.primary).accessibilityIdentifier("chat-activity-pr-menu")
                }
            }
        }
    }
}

public struct ChatPRRestoreMenu: View {
    private let model: OpenClawChatViewModel
    public init(viewModel: OpenClawChatViewModel) {
        self.model = viewModel
    }

    public var body: some View {
        let scope = self.model.prVisibilityScope
        let ids = ChatPRVisibility.shared.hidden(in: scope)
        let hidden = self.model.linkedPullRequests.filter { ids.contains($0.id.lowercased()) }
        if !hidden.isEmpty {
            Menu {
                ForEach(hidden, id: \.id) { pr in
                    let sameNumber = hidden.contains { $0.number == pr.number && $0.id != pr.id }
                    let reference = sameNumber ? pr.id : "#\(pr.number)"
                    Button { ChatPRVisibility.shared.setHidden(false, ids: [pr.id], in: scope) } label: {
                        Label(String(format: String(localized: "Show %@"), reference), systemImage: "eye")
                    }
                }
                if hidden.count > 1 {
                    Button { ChatPRVisibility.shared.setHidden(false, ids: hidden.map(\.id), in: scope) } label: {
                        Label("Show all", systemImage: "eye")
                    }
                }
            } label: { Label("Pull requests", systemImage: "arrow.triangle.branch") }
        }
    }
}
#endif
