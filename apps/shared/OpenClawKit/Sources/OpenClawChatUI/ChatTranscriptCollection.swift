#if os(iOS)
import SwiftUI
import UIKit

@MainActor
final class ChatTranscriptCell: UICollectionViewCell {
    fileprivate var displayedRevision: UInt64 = 0

    fileprivate var isLiveReply = false

    override func invalidateIntrinsicContentSize() {
        guard self.isLiveReply else {
            super.invalidateIntrinsicContentSize()
            return
        }
        UIView.performWithoutAnimation {
            super.invalidateIntrinsicContentSize()
        }
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        self.isLiveReply = false
        self.contentConfiguration = nil
    }
}

@MainActor
struct ChatTranscriptCollection<Row: View, Status: View>: UIViewRepresentable {
    typealias Item = ChatAssistantListCell
    let history: Item.History
    let boundary: ChatOlderHistoryBoundaryRow?
    let status: Status?
    let cells: [Item]
    let topInset: CGFloat
    let revision: UInt64
    let generation: UInt64
    let target: OpenClawChatSessionTarget
    let reading: ChatReadingPosition
    let phase: (ScrollPhase) -> Void
    let geometry: (CGFloat, CGFloat, CGFloat) -> Void
    let row: (Item) -> Row

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> UICollectionView {
        let layout = UICollectionViewCompositionalLayout { _, environment in
            let height = max(1, environment.container.effectiveContentSize.height)
            let size = NSCollectionLayoutSize(
                widthDimension: .fractionalWidth(1), heightDimension: .estimated(height))
            let item = NSCollectionLayoutItem(layoutSize: size)
            let group = NSCollectionLayoutGroup.vertical(layoutSize: size, subitems: [item])
            return NSCollectionLayoutSection(group: group)
        }
        let list = UICollectionView(frame: .zero, collectionViewLayout: layout)
        list.contentInsetAdjustmentBehavior = .never
        list.contentInset = .init(top: self.topInset + 6, left: 0, bottom: 7, right: 0)
        list.backgroundColor = .clear
        list.alwaysBounceVertical = true
        list.allowsSelection = false
        list.keyboardDismissMode = .interactive
        list.delegate = context.coordinator
        list.accessibilityIdentifier = "chat-native-transcript"
        context.coordinator.connect(list)
        return list
    }

    func updateUIView(_ list: UICollectionView, context: Context) {
        if list.contentInset.top != self.topInset + 6 {
            list.contentInset.top = self.topInset + 6
        }
        let indicator = context.environment.verticalScrollIndicatorVisibility
        let showsIndicator = indicator != .hidden && indicator != .never
        if list.showsVerticalScrollIndicator != showsIndicator {
            list.showsVerticalScrollIndicator = showsIndicator
        }
        context.coordinator.update(list, state: self, environment: context.environment)
    }

    static func dismantleUIView(_ list: UICollectionView, coordinator: Coordinator) {
        list.delegate = nil
        list.dataSource = nil
        coordinator.disconnect()
    }

    @MainActor
    final class Coordinator: NSObject, UICollectionViewDelegate {
        enum Element: Hashable {
            case boundary
            case status
            case row(ChatReadingRowKey)
        }

        typealias Source = UICollectionViewDiffableDataSource<Int, Element>
        private var source: Source?
        private var state: ChatTranscriptCollection?
        private var environment = EnvironmentValues()
        private var indices = [Element: Int]()
        private var visibleRevision: UInt64 = 0
        private var lastDistance: CGFloat?
        private var pendingGeometry = false

        private func configure(_ cell: ChatTranscriptCell, for element: Element) {
            guard let state else {
                cell.contentConfiguration = nil
                return
            }
            cell.isLiveReply = false
            cell.displayedRevision = self.visibleRevision
            let environment = self.environment
            switch element {
            case .boundary:
                cell.contentConfiguration = UIHostingConfiguration {
                    state.boundary.environment(\.self, environment)
                }
                .margins(.all, 0)
                .minSize(width: 0, height: 0)
            case .status:
                cell.contentConfiguration = UIHostingConfiguration {
                    state.status.environment(\.self, environment)
                }
                .margins(.all, 0)
                .minSize(width: 0, height: 0)
            case .row:
                guard let slot = self.indices[element] else {
                    cell.contentConfiguration = nil
                    return
                }
                cell.isLiveReply = state.cells[slot].id == .live
                let row = state.row(state.cells[slot])
                cell.contentConfiguration = UIHostingConfiguration {
                    row.environment(\.self, environment).id(element)
                }
                .margins(.all, 0)
                .minSize(width: 0, height: 0)
            }
        }

        func connect(_ list: UICollectionView) {
            let registration = UICollectionView
                .CellRegistration<ChatTranscriptCell, Element> { [weak self] cell, _, id in
                    self?.configure(cell, for: id)
                }
            self.source = Source(collectionView: list) { list, path, id in
                list.dequeueConfiguredReusableCell(using: registration, for: path, item: id)
            }
        }

        func disconnect() {
            if let state, state.reading.listHistory === state.history {
                state.reading.endOlderPageLanding()
                state.reading.seekRow = nil
                state.reading.listHistory = nil
            }
            self.state = nil
            self.source = nil
        }

        func update(_ list: UICollectionView, state: ChatTranscriptCollection, environment: EnvironmentValues) {
            guard let source else { return }
            let previous = self.state
            let opening = previous?.target != state.target || previous?.generation != state.generation ||
                previous?.history !== state.history
            self.visibleRevision &+= 1
            self.state = state
            self.environment = environment
            state.reading.listHistory = state.history
            state.reading.seekRow = { [weak self, weak list, weak source] id in
                guard let cell = self?.state?.cells.first(where: { $0.id == id }),
                      let path = source?.indexPath(for: .row(ChatReadingRowKey(cell))) else { return }
                list?.scrollToItem(at: path, at: .top, animated: false)
            }
            let hasBoundary = state.boundary != nil
            let hadBoundary = previous?.boundary != nil
            let hasStatus = state.status != nil
            if !opening, previous?.revision == state.revision, hasBoundary == hadBoundary,
               hasStatus == (previous?.status != nil)
            {
                for path in list.indexPathsForVisibleItems {
                    if let cell = list.cellForItem(at: path) as? ChatTranscriptCell,
                       let element = source.itemIdentifier(for: path)
                    {
                        self.configure(cell, for: element)
                    }
                }
                return
            }
            var snapshot = NSDiffableDataSourceSnapshot<Int, Element>()
            snapshot.appendSections([0])
            let ids = state.cells.map { Element.row(ChatReadingRowKey($0)) }
            let old = self.indices
            self.indices = Dictionary(uniqueKeysWithValues: ids.enumerated().map { ($1, $0) })
            if hasBoundary { snapshot.appendItems([.boundary]) }
            snapshot.appendItems(ids)
            if hasStatus { snapshot.appendItems([.status]) }
            if opening {
                self.lastDistance = nil
                state.reading.positionHistory {
                    source.applySnapshotUsingReloadData(snapshot)
                    if !ids.isEmpty {
                        list.scrollToItem(
                            at: IndexPath(item: snapshot.numberOfItems - 1, section: 0),
                            at: .bottom,
                            animated: false)
                    }
                }
            } else {
                snapshot.reconfigureItems(ids.filter { old[$0] != nil })
                source.apply(snapshot, animatingDifferences: false)
            }
        }

        func collectionView(
            _ collectionView: UICollectionView,
            willDisplay cell: UICollectionViewCell,
            forItemAt indexPath: IndexPath)
        {
            guard let cell = cell as? ChatTranscriptCell, cell.displayedRevision != self.visibleRevision,
                  let element = self.source?.itemIdentifier(for: indexPath) else { return }
            self.configure(cell, for: element)
        }

        /// Feeds what the List's SwiftUI scroll observers feed; those observers stay off this path.
        private func report(_ phase: ScrollPhase) {
            self.state?.phase(phase)
            ChatBehaviorProbe.scrollPhase(phase)
        }

        private var endPull: (@MainActor (ChatEndPullScroll) -> Void)? {
            self.environment.openClawChatEndPullScroll
        }

        private static func overscroll(_ scrollView: UIScrollView) -> CGFloat {
            ChatEndPull.overscroll(
                offsetY: scrollView.contentOffset.y,
                contentHeight: scrollView.contentSize.height,
                containerHeight: scrollView.bounds.height,
                insetTop: scrollView.adjustedContentInset.top,
                insetBottom: scrollView.adjustedContentInset.bottom)
        }

        func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
            self.report(.interacting)
            self.endPull?(.dragBegan(overscroll: Self.overscroll(scrollView)))
        }

        func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
            self.report(decelerate ? .decelerating : .idle)
            self.endPull?(.dragEnded)
        }

        func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
            self.report(.idle)
        }

        func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
            if scrollView.contentOffset.y > -scrollView.adjustedContentInset.top {
                self.report(.animating)
            }
            return true
        }

        func scrollViewDidScrollToTop(_ scrollView: UIScrollView) {
            self.report(.idle)
        }

        func scrollViewDidScroll(_ scrollView: UIScrollView) {
            self.endPull?(.scrolled(overscroll: Self.overscroll(scrollView)))
            guard !self.pendingGeometry else { return }
            self.pendingGeometry = true
            DispatchQueue.main.async { [weak self, weak scrollView] in
                guard let self, let scrollView else { return }
                self.pendingGeometry = false
                let inset = scrollView.adjustedContentInset
                let top = scrollView.contentOffset.y + inset.top
                let height = scrollView.bounds.height - inset.top - inset.bottom
                let distance = scrollView.contentSize.height - top - height
                guard distance != self.lastDistance else { return }
                self.lastDistance = distance
                self.state?.geometry(top, distance, height)
            }
        }
    }
}
#endif
