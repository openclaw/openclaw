#if os(iOS)
import SwiftUI
import UIKit

enum ChatModelScope: Hashable {
    case favorites
    case provider(String)
    case all
}

struct ChatModelPickerTabs: UIViewRepresentable {
    struct Item: Hashable {
        let scope: ChatModelScope
        let title: String
        let identifier: String
    }

    static let height: CGFloat = 44
    let items: [Item]
    let selection: ChatModelScope
    let onSelect: (ChatModelScope) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(items: self.items)
    }

    func makeUIView(context: Context) -> Host {
        let host = Host()
        host.bar.delegate = context.coordinator
        host.bar.tintColor = .label
        host.bar.items = self.items.enumerated().map { index, item in
            let tab = UITabBarItem(title: nil, image: Self.image(for: item.scope), tag: index)
            tab.accessibilityLabel = item.title
            tab.accessibilityIdentifier = item.identifier
            return tab
        }
        return host
    }

    func updateUIView(_ host: Host, context: Context) {
        context.coordinator.onSelect = self.onSelect
        let index = self.items.firstIndex { $0.scope == self.selection }
        let selected = index.flatMap { host.bar.items?[$0] }
        if host.bar.selectedItem !== selected { host.bar.selectedItem = selected }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView _: Host, context _: Context) -> CGSize? {
        CGSize(width: proposal.replacingUnspecifiedDimensions().width, height: Self.height)
    }

    private static func image(for scope: ChatModelScope) -> UIImage? {
        guard case let .provider(id) = scope, let mark = ChatProviderMarks.tabImage(for: id) else {
            let symbol = scope == .favorites ? "star.fill" : "cube"
            return UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 14))
        }
        return mark
    }

    final class Coordinator: NSObject, UITabBarDelegate {
        let items: [Item]
        var onSelect: ((ChatModelScope) -> Void)?

        init(items: [Item]) {
            self.items = items
        }

        func tabBar(_: UITabBar, didSelect item: UITabBarItem) {
            guard self.items.indices.contains(item.tag) else { return }
            self.onSelect?(self.items[item.tag].scope)
        }
    }

    final class Host: UIView {
        let bar = UITabBar()

        override init(frame: CGRect) {
            super.init(frame: frame)
            self.addSubview(self.bar)
        }

        @available(*, unavailable)
        required init?(coder _: NSCoder) {
            nil
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            if #available(iOS 26, *) {
                self.bar.frame = self.bounds.inset(by: UIEdgeInsets(top: 0, left: -16, bottom: -13, right: -16))
            } else {
                self.bar.frame = self.bounds
            }
        }
    }
}
#endif
