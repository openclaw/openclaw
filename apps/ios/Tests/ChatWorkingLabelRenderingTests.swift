import SwiftUI
import UIKit
import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatWorkingLabelRenderingTests: XCTestCase {
    func testWorkingLabelShimmerStopsWhenAnswerBegins() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        let host = UIHostingController(rootView: OpenClawChatView(
            viewModel: model, loadsOnAppear: false, showsAssistantAvatars: false, showsComposer: false))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let previousKeyWindow = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            model.clearPendingRuns()
            window.isHidden = true
            window.rootViewController = nil
            previousKeyWindow?.makeKey()
        }

        func send(_ json: String) async throws {
            let event = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(json.utf8))
            await model.handleTransportEvent(.chat(event))?.value
        }

        func checkSweeps(_ expected: Int, name: String) async throws {
            let deadline = ContinuousClock.now.advanced(by: .seconds(2))
            repeat {
                host.view.layoutIfNeeded()
                CATransaction.flush()
                try await Task.sleep(for: .milliseconds(20))
            } while self.sweepCount(in: window) != expected && ContinuousClock.now < deadline
            XCTAssertEqual(self.sweepCount(in: window), expected, name)
        }

        try await checkSweeps(0, name: "Idle chat")
        try await send(#"{"runId":"r","sessionKey":"main","state":"status","phase":"starting_model","seq":1}"#)
        try await checkSweeps(1, name: "Visible working label")
        XCTAssertTrue(model.hasBlockingRunActivity)
        XCTAssertNotNil(model.runWorkingLabel)
        try await send(
            #"""
            {"runId":"r","sessionKey":"main","state":"delta",
             "message":{"role":"assistant","content":[{"type":"text","text":"The answer is ready to read."}]}}
            """#)
        XCTAssertTrue(model.hasBlockingRunActivity)
        XCTAssertNotNil(model.liveUsageRunID)
        XCTAssertNil(model.runWorkingLabel)
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(self.sweepCount(in: window), 1, "The label keeps its 0.4 s as it moves below the answer")
        try await checkSweeps(0, name: "Working under the answer does not start a second animation")
        try await Task.sleep(for: .seconds(1))
        self.attach(window, name: "Working below the streaming answer")

        let row = #"{"role":"assistant","content":"Ready","__openclaw":{"runId":"r"},"stopReason":"stop"}"#
        try model.replaceMessages([JSONDecoder().decode(OpenClawChatMessage.self, from: Data(row.utf8))])
        try await checkSweeps(0, name: "Saved reply, run still active")
        try await Task.sleep(for: .milliseconds(400))
        let list = try XCTUnwrap(self.list(in: host.view))
        let running = list.contentSize.height
        try await send(#"{"runId":"r","sessionKey":"main","state":"aborted"}"#)
        XCTAssertFalse(model.hasBlockingRunActivity)
        try await checkSweeps(0, name: "Finished run")
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(list.contentSize.height, running, accuracy: 0.5, "Working leaves without moving the reply")
    }

    private func list(in view: UIView) -> UICollectionView? {
        view as? UICollectionView ?? view.subviews.lazy.compactMap { self.list(in: $0) }.first
    }

    func testLabelReplacedDuringItsFadeDoesNotComeBack() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let previousKeyWindow = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previousKeyWindow?.makeKey()
        }
        for _ in 1...5 {
            let host = UIHostingController(
                rootView: ChatTypingIndicatorBubble(showsAssistantAvatar: false, status: "Waiting for a response…"))
            window.rootViewController = host
            window.makeKeyAndVisible()
            host.view.layoutIfNeeded()
            try await Task.sleep(for: .milliseconds(30))
            Self.blockMainThread(milliseconds: 120)
            host.rootView = ChatTypingIndicatorBubble(showsAssistantAvatar: false, status: nil)
            host.view.layoutIfNeeded()
            try await Task.sleep(for: .milliseconds(700))
            let deadline = ContinuousClock.now.advanced(by: .seconds(3))
            while self.sweepCount(in: window) != 0, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(50))
            }
            XCTAssertEqual(self.sweepCount(in: window), 0, "The replaced label came back")
        }
    }

    private static func blockMainThread(milliseconds: UInt32) {
        usleep(milliseconds * 1000)
    }

    private func sweepCount(in view: UIView) -> Int {
        var layers = [view.layer]
        var views = [view]
        while let next = views.popLast() {
            guard !next.isHidden else { continue }
            views.append(contentsOf: next.subviews)
            layers.append(next.layer)
        }
        var visited = Set<ObjectIdentifier>()
        var count = 0
        while let layer = layers.popLast() {
            guard !layer.isHidden, visited.insert(ObjectIdentifier(layer)).inserted else { continue }
            if layer.animation(forKey: "sweep") != nil { count += 1 }
            layers.append(contentsOf: layer.sublayers ?? [])
            if let mask = layer.mask { layers.append(mask) }
        }
        return count
    }

    private func attach(_ window: UIWindow, name: String) {
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let attachment = XCTAttachment(image: image)
        attachment.name = name
        attachment.lifetime = .keepAlways
        self.add(attachment)
    }
}
