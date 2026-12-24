import SwiftUI
import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatAudioPositionTests: XCTestCase {
    func testScrubbingUsesTheDurationLineWithoutGrowingTheCard() {
        for width: CGFloat in [240, 320] {
            let proposal = CGSize(width: width, height: 500)
            let preview = ChatMediaAudioAttachment(
                artifactId: "sample",
                label: "Intro.m4a",
                durationSeconds: 14,
                resolverReady: true,
                playbackAllowed: { true },
                load: { _ in nil })
            let playing = ChatResourceTile(name: "Intro.m4a") {
                Image(systemName: "pause.fill")
            } detail: {
                ChatAudioPosition(time: .constant(3), duration: 14, label: "0:03 / 0:14")
            }
            let height = UIHostingController(rootView: preview).sizeThatFits(in: proposal).height
            XCTAssertGreaterThan(height, 0)
            XCTAssertEqual(
                UIHostingController(rootView: playing).sizeThatFits(in: proposal).height,
                height,
                accuracy: 0.5)
        }
    }
}
