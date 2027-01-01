import XCTest
@testable import OpenClaw

final class RootSearchEmptyPageRankingTests: XCTestCase {
    func testSkipsBothPageSourcesUntilThereIsAQuery() {
        var reads = 0
        func pages() -> [RootSearchPage] {
            reads += 1
            return [RootSearchPage(id: "Usage", title: "Usage", systemImage: "doc", kind: .page, target: .newChat)]
        }
        XCTAssertTrue(RootSearchRanking.pages(base: pages(), catalog: pages(), query: "").isEmpty)
        XCTAssertEqual(reads, 0)
        XCTAssertEqual(RootSearchRanking.pages(base: pages(), catalog: [], query: "u").map(\.id), ["Usage"])
        XCTAssertEqual(reads, 1)
    }
}
