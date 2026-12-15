import OpenClawKit
import SwiftUI
import UIKit
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatLiveListRowsTests: XCTestCase {
    func testUngroupedStreamingAndWorkingKeepSeparateListRows() async throws {
        let scene = try XCTUnwrap(
            UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
                .first { $0.activationState == .foregroundActive })
        let previousKeyWindow = scene.windows.first(where: \.isKeyWindow)
        defer { previousKeyWindow?.makeKeyAndVisible() }
        for overlapping in [false, true] {
            let model = OpenClawChatViewModel(
                sessionKey: "main", transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
            defer { model.detachTransport() }
            let input = OpenClawChatMessage(
                role: "user",
                content: [.init(type: "text", text: "Check the riverside route.")],
                timestamp: nil,
                transcriptRunID: overlapping ? "route" : nil)
            model.replaceMessages([input])
            model.adoptRun(runId: "route", bufferedText: "The riverside route is open.")
            if overlapping { model.updateActiveSessionRunIDs(["route", "other"]) }
            model.flushPendingStreamingAssistantDisplay()
            XCTAssertEqual(model.displayedStreamingAssistantText, "The riverside route is open.")
            XCTAssertTrue(model.hasBlockingRunActivity)
            XCTAssertEqual(model.liveUsageRunID, "route")
            let runs = Set(model.liveAdvertisedRunIDs).union(model.liveLocalRunIDs)
            let rows = ChatTranscriptRow.build(from: model.transcriptMessages)
            for search in [false, true] {
                let cells = ChatAssistantListCell.History().project(
                    rows: rows,
                    model: model,
                    liveRunID: runs.count == 1 ? runs.first : nil,
                    hasLive: true,
                    search: search)
                XCTAssertEqual(cells.last?.id, .live)
                XCTAssertNil(cells.last?.group.runID)
            }
            let host = UIHostingController(rootView: OpenClawChatView(
                viewModel: model, loadsOnAppear: false, showsComposer: false)
                .transaction { $0.disablesAnimations = true })
            let window = UIWindow(windowScene: scene)
            window.frame = scene.screen.bounds
            window.rootViewController = host
            window.makeKeyAndVisible()
            defer {
                window.isHidden = true
                window.rootViewController = nil
            }
            for _ in 0..<5 {
                host.view.layoutIfNeeded()
                try await Task.sleep(for: .milliseconds(20))
            }
            XCTAssertEqual(model.messages.map(\.id), [input.id])
            let collection = try XCTUnwrap(Self.collection(in: host.view))
            let liveRows = collection.visibleCells.filter { Self.containsLiveMarker(in: $0) }
            XCTAssertEqual(
                liveRows.count,
                2,
                "Streaming text and Working need independent native rows; overlapping=\(overlapping)")
            try await Task.sleep(for: .milliseconds(350))
            Self.finishAnimations(in: window.layer)
            let attachment = XCTAttachment(image: UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            })
            attachment.name = overlapping ? "overlapping-live-rows" : "unknown-boundary-live-rows"
            attachment.lifetime = .keepAlways
            self.add(attachment)
        }
    }

    private static func finishAnimations(in layer: CALayer) {
        layer.removeAllAnimations()
        layer.sublayers?.forEach { Self.finishAnimations(in: $0) }
    }

    private static func containsLiveMarker(in view: UIView) -> Bool {
        if let marker = view as? ChatReadingPosition.Marker, marker.key == .cell(.live) { return true }
        return view.subviews.contains { Self.containsLiveMarker(in: $0) }
    }

    private static func collection(in view: UIView) -> UICollectionView? {
        if let collection = view as? UICollectionView { return collection }
        return view.subviews.lazy.compactMap { Self.collection(in: $0) }.first
    }
}
