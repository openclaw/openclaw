import SwiftUI
import Testing
@testable import OpenClawChatUI

/// The reactions pill shows the three most used faces, ties in arrival order, and counts people,
/// never emoji.
struct ChatReactionSummaryTests {
    private static func reaction(_ emoji: String, _ count: Int) -> OpenClawChatReactionSummary {
        OpenClawChatReactionSummary(emoji: emoji, count: count, identities: [])
    }

    private static func reaction(_ emoji: String, by people: [String]) -> OpenClawChatReactionSummary {
        OpenClawChatReactionSummary(
            emoji: emoji,
            count: people.count,
            identities: people.map { OpenClawChatReactionIdentity(id: $0) })
    }

    @Test func `no reactions has no pill`() {
        #expect(ChatReactionSummary([]) == nil)
    }

    @Test func `one reaction shows its face and one person`() throws {
        let summary = try #require(ChatReactionSummary([Self.reaction("❤️", 1)]))
        #expect(summary.faces == ["❤️"])
        #expect(summary.people == 1)
    }

    @Test func `one person with several emoji is still one person`() throws {
        let summary = try #require(ChatReactionSummary([
            Self.reaction("👍", by: ["victor"]), Self.reaction("🚀", by: ["victor"]),
        ]))
        #expect(summary.faces == ["👍", "🚀"])
        #expect(summary.people == 1)
    }

    @Test func `known agents do not count as people`() throws {
        let summary = try #require(ChatReactionSummary([Self.reaction("👍", by: ["casey", "agent:main"])]))
        #expect(summary.people == 1)
    }

    @Test func `capped reaction count excludes only known agents`() throws {
        let capped = OpenClawChatReactionSummary(
            emoji: "👍", count: 5, identities: [.init(id: "casey"), .init(id: "agent:main")])
        let summary = try #require(ChatReactionSummary([capped, Self.reaction("🎉", by: ["casey"])]))
        #expect(summary.people == 4)
    }

    @Test func `people are counted once across emoji`() throws {
        let summary = try #require(ChatReactionSummary([
            Self.reaction("👍", by: ["obviyus", "victor"]), Self.reaction("🚀", by: ["josh", "victor"]),
        ]))
        #expect(summary.people == 3)
    }

    @Test func `a capped identity list never counts fewer people than the busiest emoji`() throws {
        let capped = OpenClawChatReactionSummary(
            emoji: "🎉",
            count: 12,
            identities: [OpenClawChatReactionIdentity(id: "victor")])
        let summary = try #require(ChatReactionSummary([capped, Self.reaction("👀", by: ["josh"])]))
        #expect(summary.people == 12)
    }

    @Test @MainActor func `single and grouped user reactions leave a visible capsule around the faces`() throws {
        for theme in [ColorScheme.light, .dark] {
            for reactions in [[Self.reaction("👍", 1)], [Self.reaction("👍", 1), Self.reaction("🎉", 1)]] {
                let summary = try #require(ChatReactionSummary(reactions))
                let label = ImageRenderer(content: ChatReactionPillLabel(summary: summary)
                    .environment(\.openClawReactionPillOnUserBubble, true)
                    .environment(\.colorScheme, theme))
                let image = try #require(label.cgImage)
                #expect(image.width >= image.height + 4)
                let surface = ImageRenderer(content: OpenClawChatTheme.userBubbleSurface(in: theme, accent: nil)
                    .frame(width: 1, height: 1).environment(\.colorScheme, theme))
                let bubble = try #require(surface.cgImage)
                let edge = try Self.pixel(image, x: 4, y: image.height / 2)
                #expect(try edge == (Self.pixel(bubble, x: 0, y: 0)))
                #expect(try edge != (Self.pixel(image, x: 1, y: image.height / 2)))
            }
        }
    }

    private static func pixel(_ image: CGImage, x: Int, y: Int) throws -> [UInt8] {
        let cropped = try #require(image.cropping(to: CGRect(x: x, y: y, width: 1, height: 1)))
        var bytes = [UInt8](repeating: 0, count: 4)
        try bytes.withUnsafeMutableBytes { buffer in
            let context = try #require(CGContext(
                data: buffer.baseAddress,
                width: 1,
                height: 1,
                bitsPerComponent: 8,
                bytesPerRow: 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            context.draw(cropped, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        }
        return bytes
    }

    @Test func `the three most used faces show, ties keep arrival order`() throws {
        let summary = try #require(ChatReactionSummary([
            Self.reaction("👍", 1), Self.reaction("🎉", 3), Self.reaction("👀", 2),
            Self.reaction("🚀", 3), Self.reaction("😂", 1),
        ]))
        #expect(summary.faces == ["🎉", "🚀", "👀"])
    }

    @Test func pillLabelIncludesAllReactionGroupsInTranscriptOrder() throws {
        let reactions: [OpenClawChatReactionSummary] = [
            .init(emoji: "👍", count: 2, identities: [.init(id: "casey", label: "Casey"), .init(id: "viewer")]),
            .init(emoji: "🚀", count: 1, identities: [.init(id: "morgan", label: "Morgan")]),
            .init(emoji: "🎉", count: 1, identities: [.init(id: "robin", label: "Robin")]),
            .init(emoji: "👀", count: 1, identities: [.init(id: "viewer")]),
        ]
        let summary = try #require(ChatReactionSummary(reactions))
        #expect(summary.faces == ["👍", "🚀", "🎉"])
        #expect(ChatReactionNames.pillLabel(reactions, viewerID: "viewer") ==
            "You, Casey reacted with 👍; Morgan reacted with 🚀; Robin reacted with 🎉; You reacted with 👀")
    }
}
