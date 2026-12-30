import Foundation
import SwiftUI
import Testing
#if os(iOS)
import UIKit
#endif
@testable import OpenClawChatUI

/// Coverage for the fit decision the shared table takes from the width its reply actually has: the
/// reported iPhone case must bound its columns and wrap, and only a table that cannot keep its
/// columns readable may fall back to horizontal scrolling.
@MainActor
struct ChatMarkdownTableColumnWidthTests {
    /// What an iPhone 15 (390 pt) reply leaves for the table card once the chat's own margins and
    /// the bubble padding are taken off it.
    private static let compactCardWidth: CGFloat = 366
    /// A desktop reply width, where the same table has room for every column on one line.
    private static let wideCardWidth: CGFloat = 1200
    /// The column count of the table reported in the issue.
    private static let reportedColumns = 2

    @Test func `the reported table bounds its columns to the compact reply width`() {
        let columns = CGFloat(Self.reportedColumns)
        #expect(!ChatMarkdownTableView.overflowsReplyWidth(
            cardWidth: Self.compactCardWidth,
            columns: Self.reportedColumns))
        let width = ChatMarkdownTableView.sharedColumnWidth(
            cardWidth: Self.compactCardWidth,
            columns: Self.reportedColumns)
        // Both columns stay inside the card instead of one of them running off the screen: two
        // bounded columns plus the gap between them add up to the card's content width.
        let content = Self.compactCardWidth
            - (ChatMarkdownTableView.cardPadding * 2)
            - (ChatMarkdownTableView.columnSpacing * (columns - 1))
        #expect(abs((width * columns) - content) < 0.01)
        #expect(width >= ChatMarkdownTableView.minimumColumnWidth)
    }

    @Test func `a table that cannot keep readable columns scrolls at the minimum width`() {
        let columns = 6
        #expect(ChatMarkdownTableView.overflowsReplyWidth(
            cardWidth: Self.compactCardWidth,
            columns: columns))
        // Six equal columns would be far too narrow to read on a phone, so the table keeps the
        // readable minimum and becomes wider than the card, which is what makes it scroll.
        let shared = ChatMarkdownTableView.sharedColumnWidth(
            cardWidth: Self.compactCardWidth,
            columns: columns)
        #expect(shared < ChatMarkdownTableView.minimumColumnWidth)
        let scrolledWidth = (ChatMarkdownTableView.minimumColumnWidth * CGFloat(columns))
            + (ChatMarkdownTableView.columnSpacing * CGFloat(columns - 1))
        #expect(scrolledWidth > Self.compactCardWidth)
    }

    @Test(arguments: [343, 361, 370, 408, 736] as [CGFloat], [
        HorizontalAlignment.leading, .center, .trailing,
    ])
    func `a scrolling table ends inside a column`(cardWidth: CGFloat, alignment: HorizontalAlignment) {
        let columns = 8
        #expect(ChatMarkdownTableView.overflowsReplyWidth(cardWidth: cardWidth, columns: columns))
        let width = ChatMarkdownTableView.scrollingColumnWidth(
            cardWidth: cardWidth,
            alignments: Array(repeating: alignment, count: columns))
        #expect(width >= ChatMarkdownTableView.minimumScrollingColumnWidth)
        let shown = (cardWidth - ChatMarkdownTableView.cardPadding)
            .truncatingRemainder(dividingBy: width + ChatMarkdownTableView.columnSpacing)
        let expected: ClosedRange<CGFloat> = switch alignment {
        case .trailing: 0.85...0.95
        case .center: 0.5...0.7
        default: 0.3...0.5
        }
        #expect(expected.contains(shown / width))
        let gridWidth = width * CGFloat(columns) + ChatMarkdownTableView.columnSpacing * CGFloat(columns - 1)
        #expect(gridWidth + 2 * ChatMarkdownTableView.cardPadding > cardWidth)
    }

    @Test func `a wide reply keeps every column bounded without scrolling`() {
        let columns = 6
        #expect(!ChatMarkdownTableView.overflowsReplyWidth(
            cardWidth: Self.wideCardWidth,
            columns: columns))
        let width = ChatMarkdownTableView.sharedColumnWidth(
            cardWidth: Self.wideCardWidth,
            columns: columns)
        #expect(width > ChatMarkdownTableView.minimumColumnWidth)
    }

    @Test func `an unmeasured reply width never reports overflow`() {
        // The card width arrives from the first layout pass; before that the table must not decide
        // that it needs a scroller.
        #expect(!ChatMarkdownTableView.overflowsReplyWidth(cardWidth: 0, columns: 6))
    }

    @Test func `larger text scrolls instead of splitting words across narrow columns`() {
        #expect(!ChatMarkdownTableView.overflowsReplyWidth(cardWidth: 500, columns: 3))
        #expect(ChatMarkdownTableView.overflowsReplyWidth(cardWidth: 500, columns: 3, textScale: 3))
        let width = ChatMarkdownTableView.scrollingColumnWidth(
            cardWidth: 500,
            alignments: [.leading, .leading, .leading],
            textScale: 3)
        #expect(width >= 3 * ChatMarkdownTableView.minimumScrollingColumnWidth)
        #expect(width < 500)
    }

    @Test func `a narrow one column table keeps its scaled width and pans`() {
        let cardWidth: CGFloat = 270
        #expect(ChatMarkdownTableView.overflowsReplyWidth(cardWidth: cardWidth, columns: 1, textScale: 3))
        let width = ChatMarkdownTableView.scrollingColumnWidth(
            cardWidth: cardWidth,
            alignments: [.leading],
            textScale: 3)
        #expect(width >= 3 * ChatMarkdownTableView.minimumScrollingColumnWidth)
        #expect(width + 2 * ChatMarkdownTableView.cardPadding > cardWidth)
    }

    @Test(
        arguments: [1, 2, 3, 6],
        [270, 320, 366, 500, 736] as [CGFloat])
    func `scrolling columns never drop below the scaled readable width`(columns: Int, cardWidth: CGFloat) {
        for textScale in [1, 1.5, 2, 3] as [CGFloat] {
            guard ChatMarkdownTableView.overflowsReplyWidth(
                cardWidth: cardWidth,
                columns: columns,
                textScale: textScale)
            else { continue }
            let width = ChatMarkdownTableView.scrollingColumnWidth(
                cardWidth: cardWidth,
                alignments: Array(repeating: .leading, count: columns),
                textScale: textScale)
            #expect(
                width >= textScale * ChatMarkdownTableView.minimumScrollingColumnWidth,
                "text scale \(textScale)")
        }
    }

    #if os(iOS)
    @Test(arguments: [1, 2, 3])
    func `a narrow table has room to pan at accessibility text size`(columns: Int) async throws {
        let table = ChatMarkdownTable(
            header: Array(repeating: "Identifier", count: columns),
            alignments: Array(repeating: .leading, count: columns),
            rows: [Array(repeating: "Internationalization", count: columns)])
        let host = UIHostingController(rootView: ChatMarkdownTableView(
            table: table,
            typography: .response,
            alwaysScrolls: false,
            replyWidth: 270)
            .frame(width: 270)
            .environment(\.dynamicTypeSize, .accessibility5))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 800))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        for _ in 0..<500 where Self.scrollView(in: host.view).map({ $0.contentSize.width <= $0.bounds.width }) ?? true {
            try await Task.sleep(for: .milliseconds(10))
            window.layoutIfNeeded()
        }

        let scroller = try #require(Self.scrollView(in: host.view))
        #expect(scroller.contentSize.width > scroller.bounds.width)
        #expect(scroller.contentSize.width >= CGFloat(columns) * 270)
    }

    private static func scrollView(in view: UIView) -> UIScrollView? {
        if let scroller = view as? UIScrollView { return scroller }
        return view.subviews.lazy.compactMap { Self.scrollView(in: $0) }.first
    }
    #endif
}
