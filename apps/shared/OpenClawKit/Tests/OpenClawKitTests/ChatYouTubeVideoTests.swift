import Foundation
import XCTest
@testable import OpenClawChatUI

final class ChatYouTubeVideoTests: XCTestCase {
    private static let shortcode = #"[embed url="https://youtu.be/AbCdEfGhI_1?t=1m30s&si=ignored" title="Video" /]"#

    private func assistant(
        _ text: String,
        openClaw: [String: Any] = ["id": "m-1", "seq": 1]) throws -> OpenClawChatMessage
    {
        let object: [String: Any] = [
            "role": "assistant",
            "content": [["type": "text", "text": text]],
            "__openclaw": openClaw,
        ]
        return try JSONDecoder().decode(OpenClawChatMessage.self, from: JSONSerialization.data(withJSONObject: object))
    }

    func testAssistantEmbedPreservesCodeAndUsesProjectedPolicyOnce() {
        let text = "Code: `[embed url=\"https://youtu.be/JkLmNoPqR_2\" /]`\n\n" + Self.shortcode
        let preview = OpenClawChatCanvasPreview(
            kind: "canvas",
            surface: "assistant_message",
            render: "url",
            title: "Video",
            preferredHeight: nil,
            url: "https://www.youtube.com/watch?v=AbCdEfGhI_1&t=90",
            viewId: nil,
            sandbox: "strict")
        let content = [OpenClawChatMessageContent(type: "text", text: text), .init(type: "canvas", preview: preview)]
        let answer = OpenClawChatMessage(role: "assistant", content: content, timestamp: nil)
        XCTAssertEqual(answer.content, content)
        let shown = answer.presentingYouTubeEmbeds(restoredFromCache: false)
        XCTAssertEqual(shown.content.compactMap(\.preview), [preview])
        XCTAssertEqual(
            shown.content.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines),
            #"Code: `[embed url="https://youtu.be/JkLmNoPqR_2" /]`"#)
        XCTAssertEqual(
            OpenClawChatMessage(role: "user", content: [content[0]], timestamp: nil)
                .presentingYouTubeEmbeds(restoredFromCache: false).content,
            [content[0]])
    }

    func testCachedRepliesStayLiteralUntilLiveHistoryArrives() throws {
        let preview = OpenClawChatCanvasPreview(
            kind: "canvas",
            surface: "assistant_message",
            render: "url",
            title: "Video",
            preferredHeight: nil,
            url: "https://www.youtube.com/watch?v=AbCdEfGhI_1&t=90",
            viewId: nil,
            sandbox: "strict")
        let replies = try [
            self.assistant(Self.shortcode),
            self.assistant(Self.shortcode, openClaw: ["id": "m-2", "seq": 2, "catalogSource": true]),
            OpenClawChatMessage(
                role: "assistant",
                content: [.init(type: "text", text: Self.shortcode), .init(type: "canvas", preview: preview)],
                timestamp: nil),
        ]
        let cached = OpenClawChatSQLiteTranscriptCache.cacheableMessages(replies)
        let restored = try cached.map { try JSONDecoder().decode(
            OpenClawChatMessage.self,
            from: JSONEncoder().encode($0)) }
        XCTAssertEqual(restored.map { $0.content.first?.text }, Array(repeating: Self.shortcode, count: 3))
        for message in restored {
            XCTAssertEqual(message.presentingYouTubeEmbeds(restoredFromCache: true).content, message.content)
        }
        XCTAssertEqual(
            replies[0].presentingYouTubeEmbeds(restoredFromCache: false).content
                .compactMap { $0.preview?.youTubeVideo?.watch.absoluteString },
            ["https://www.youtube.com/watch?v=AbCdEfGhI_1&t=90"])
        XCTAssertEqual(replies[1].presentingYouTubeEmbeds(restoredFromCache: false).content, replies[1].content)
        XCTAssertEqual(
            replies[2].presentingYouTubeEmbeds(restoredFromCache: false).content.compactMap(\.preview?.sandbox),
            ["strict"])
    }

    func testHTMLAndLinkTextStayLiteral() throws {
        for text in [
            "Example: <code>\(Self.shortcode)</code>",
            "<div>\n\(Self.shortcode)\n</div>",
            "[see](https://example.com \"\(Self.shortcode.replacingOccurrences(of: "\"", with: "'"))\")",
        ] {
            let reply = try self.assistant(text)
            XCTAssertEqual(reply.presentingYouTubeEmbeds(restoredFromCache: false).content, reply.content, text)
        }
    }

    @MainActor
    func testOnePlayerAtATimeAndNativeMediaInterruptsIt() {
        final class Attachment: ChatMediaPlaybackOwner {
            var stopped = false
            func stopForMediaPlaybackInterruption() {
                self.stopped = true
            }
        }
        let playback = ChatYouTubePlayback()
        let first = UUID()
        let second = UUID()
        playback.start(first)
        playback.start(second)
        XCTAssertEqual(playback.activeCard, second)
        playback.stop(first)
        XCTAssertEqual(playback.activeCard, second)
        let attachment = Attachment()
        ChatMediaPlaybackCoordinator.shared.activate(attachment)
        XCTAssertNil(playback.activeCard)
        playback.start(first)
        XCTAssertTrue(attachment.stopped)
        playback.stop(first)
        XCTAssertNil(playback.activeCard)
        XCTAssertFalse(ChatMediaPlaybackCoordinator.shared.isActive(playback))
    }

    @MainActor
    func testALaterPlaybackActionWinsOverAPendingYouTubeTap() {
        final class Attachment: ChatMediaPlaybackOwner {
            func stopForMediaPlaybackInterruption() {}
        }
        let playback = ChatYouTubePlayback()
        let card = UUID()
        let tap = playback.claim()
        let attachment = Attachment()
        ChatMediaPlaybackCoordinator.shared.activate(
            attachment,
            intent: ChatMediaPlaybackCoordinator.shared.claimPlaybackIntent())
        XCTAssertFalse(playback.isCurrent(tap))
        XCTAssertFalse(playback.start(card, intent: tap))
        XCTAssertNil(playback.activeCard)
        XCTAssertTrue(ChatMediaPlaybackCoordinator.shared.isActive(attachment))
        let next = playback.claim()
        XCTAssertTrue(playback.start(card, intent: next))
        XCTAssertEqual(playback.activeCard, card)
        playback.stop(card)
    }

    func testLiteralTagExamplesDoNotSwallowARealEmbed() throws {
        let text = "Open with `[embed url=\"https://youtu.be/M7lc1UVf-VE\"]`\n\n" + Self.shortcode +
            "\n\nthen close with `[/embed]`."
        let shown = try self.assistant(text).presentingYouTubeEmbeds(restoredFromCache: false)
        XCTAssertEqual(
            shown.content.compactMap { $0.preview?.youTubeVideo?.watch.absoluteString },
            ["https://www.youtube.com/watch?v=AbCdEfGhI_1&t=90"])
        XCTAssertEqual(shown.content.compactMap(\.text).first?.contains("[/embed]"), true)
    }

    func testStructuredPreviewWinsWhenOnlyTheStartTimeDiffers() {
        let strict = OpenClawChatCanvasPreview(
            kind: "canvas",
            surface: "assistant_message",
            render: "url",
            title: "Demo",
            preferredHeight: nil,
            url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
            viewId: nil,
            sandbox: "strict")
        let reply = OpenClawChatMessage(
            role: "assistant",
            content: [
                .init(type: "text", text: #"[embed url="https://youtu.be/M7lc1UVf-VE?t=5" /]"#),
                .init(type: "canvas", preview: strict),
            ],
            timestamp: nil)
        XCTAssertEqual(reply.presentingYouTubeEmbeds(restoredFromCache: false).content.compactMap(\.preview), [strict])
        let chapters = OpenClawChatMessage(
            role: "assistant",
            content: [
                .init(
                    type: "text",
                    text: #"[embed url="https://youtu.be/M7lc1UVf-VE?t=5" /] [embed url="https://youtu.be/M7lc1UVf-VE?t=90" /]"#),
                .init(type: "canvas", preview: strict),
            ],
            timestamp: nil)
        XCTAssertEqual(
            chapters.presentingYouTubeEmbeds(restoredFromCache: false).content.compactMap(\.preview?.sandbox),
            ["strict", "strict"])
    }

    func testALiteralOpenerDoesNotSwallowARealPairedEmbed() throws {
        let text = "Open with `[embed url=\"https://youtu.be/M7lc1UVf-VE\"]`, for example:\n\n" +
            "[embed url=\"https://youtu.be/AbCdEfGhI_1\"]Demo[/embed]"
        let shown = try self.assistant(text).presentingYouTubeEmbeds(restoredFromCache: false)
        XCTAssertEqual(
            shown.content.compactMap { $0.preview?.youTubeVideo?.watch.absoluteString },
            ["https://www.youtube.com/watch?v=AbCdEfGhI_1"])
        XCTAssertEqual(shown.content.compactMap(\.text).first?.contains("`[embed url="), true)
    }

    func testTheSameVideoAtTwoTimesKeepsBothCards() throws {
        let text = #"[embed url="https://youtu.be/M7lc1UVf-VE?t=5" /] and [embed url="https://youtu.be/M7lc1UVf-VE?t=90" /]"#
        let shown = try self.assistant(text).presentingYouTubeEmbeds(restoredFromCache: false)
        XCTAssertEqual(
            shown.content.compactMap { $0.preview?.youTubeVideo?.watch.absoluteString },
            ["https://www.youtube.com/watch?v=M7lc1UVf-VE&t=5", "https://www.youtube.com/watch?v=M7lc1UVf-VE&t=90"])
    }

    func testAnExactStructuredPreviewKeepsTheOtherChapter() {
        let clip = OpenClawChatCanvasPreview(
            kind: "canvas",
            surface: "assistant_message",
            render: "url",
            title: "Clip",
            preferredHeight: nil,
            url: "https://www.youtube.com/watch?v=M7lc1UVf-VE&t=90",
            viewId: nil,
            sandbox: "strict")
        let text = #"[embed url="https://youtu.be/M7lc1UVf-VE?t=5" /] [embed url="https://youtu.be/M7lc1UVf-VE?t=90" /]"#
        let reply = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: text), .init(type: "canvas", preview: clip)],
            timestamp: nil)
        let previews = reply.presentingYouTubeEmbeds(restoredFromCache: false).content.compactMap(\.preview)
        XCTAssertEqual(previews.compactMap { $0.youTubeVideo?.watch.absoluteString }, [
            "https://www.youtube.com/watch?v=M7lc1UVf-VE&t=5",
            "https://www.youtube.com/watch?v=M7lc1UVf-VE&t=90",
        ])
        XCTAssertEqual(previews.map(\.sandbox), ["strict", "strict"])
        XCTAssertEqual(previews.last, clip)
    }

    func testARepeatedShortcodeReplacedByAPreviewShowsOneCard() {
        let clip = OpenClawChatCanvasPreview(
            kind: "canvas",
            surface: "assistant_message",
            render: "url",
            title: "Clip",
            preferredHeight: nil,
            url: "https://www.youtube.com/watch?v=M7lc1UVf-VE&t=90",
            viewId: nil,
            sandbox: "strict")
        let tag = #"[embed url="https://youtu.be/M7lc1UVf-VE?t=5" /]"#
        let reply = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: tag + " " + tag), .init(type: "canvas", preview: clip)],
            timestamp: nil)
        XCTAssertEqual(reply.presentingYouTubeEmbeds(restoredFromCache: false).content.compactMap(\.preview), [clip])
    }

    func testOnlyCanonicalYouTubeDestinationsSurvive() throws {
        let video = try XCTUnwrap(ChatYouTubeVideo("https://m.youtube.com/shorts/AbCdEfGhI_1?t=3s&token=discard"))
        XCTAssertEqual(video.watch.absoluteString, "https://www.youtube.com/watch?v=AbCdEfGhI_1&t=3")
        XCTAssertEqual(video.cover.absoluteString, "https://i.ytimg.com/vi/AbCdEfGhI_1/hqdefault.jpg")
        XCTAssertEqual(
            video.player.absoluteString,
            "https://www.youtube-nocookie.com/embed/AbCdEfGhI_1?playsinline=1&autoplay=1&start=3")
        for url in [
            "http://youtu.be/AbCdEfGhI_1",
            "https://name@youtu.be/AbCdEfGhI_1",
            "https://youtu.be.evil.example/AbCdEfGhI_1",
            "https://youtu.be:444/AbCdEfGhI_1",
            "https://youtu.be/bad-id",
            "https://youtu.be/AbCdEfGhI_1?t=1&t=2",
        ] {
            XCTAssertNil(ChatYouTubeVideo(url), url)
        }
    }
}
