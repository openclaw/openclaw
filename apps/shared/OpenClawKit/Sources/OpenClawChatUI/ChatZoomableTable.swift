import SwiftUI

extension ChatMarkdownTable {
    var copyText: String {
        func line(_ cells: [String]) -> String {
            // Cells arrive with `\|` already unescaped; restore it so a pipe stays inside its cell.
            "| " + cells.map { $0.replacingOccurrences(of: "|", with: "\\|") }.joined(separator: " | ") + " |"
        }
        let separator = self.alignments.map { alignment in
            switch alignment {
            case .leading: "---"
            case .center: ":---:"
            case .trailing: "---:"
            }
        }
        return ([self.header, separator] + self.rows).map(line).joined(separator: "\n")
    }
}

#if os(iOS)
struct ChatZoomableTable<Grid: View>: UIViewControllerRepresentable {
    let grid: Grid

    func makeUIViewController(context: Context) -> Controller {
        Controller(grid: self.grid)
    }

    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.host.rootView = self.grid
        controller.view.setNeedsLayout()
    }

    final class Controller: UIViewController, UIScrollViewDelegate {
        let host: UIHostingController<Grid>
        let scroller = UIScrollView()
        private var lastWidth: CGFloat = 0

        init(grid: Grid) {
            self.host = UIHostingController(rootView: grid)
            super.init(nibName: nil, bundle: nil)
        }

        @available(*, unavailable)
        required init?(coder _: NSCoder) {
            nil
        }

        override func viewDidLoad() {
            super.viewDidLoad()
            self.view.addSubview(self.scroller)
            self.addChild(self.host)
            self.scroller.addSubview(self.host.view)
            self.host.didMove(toParent: self)
            self.scroller.delegate = self
            self.scroller.maximumZoomScale = 4
            self.scroller.contentInsetAdjustmentBehavior = .never
            self.host.safeAreaRegions = []
        }

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            self.scroller.frame = self.view.bounds.inset(by: self.view.safeAreaInsets)
            let size = self.host.sizeThatFits(in: CGSize(
                width: UIView.layoutFittingExpandedSize.width,
                height: .greatestFiniteMagnitude))
            let width = self.scroller.bounds.width
            guard size.width > 0, width > 0 else { return }
            let fitted = min(1, width / size.width)
            let wasFitted = self.lastWidth == 0 || abs(self.scroller.zoomScale - self.scroller.minimumZoomScale) < 0.001
            if self.host.view.bounds.size != size {
                self.host.view.bounds = CGRect(origin: .zero, size: size)
                self.host.view.frame.origin = .zero
                self.scroller.contentSize = self.host.view.frame.size
            }
            self.scroller.minimumZoomScale = fitted
            if wasFitted { self.scroller.zoomScale = fitted }
            self.lastWidth = width
        }

        func viewForZooming(in _: UIScrollView) -> UIView? {
            self.host.view
        }
    }
}
#endif
