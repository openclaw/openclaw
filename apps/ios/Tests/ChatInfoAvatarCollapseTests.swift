import CoreGraphics
import Testing
@testable import OpenClaw

@Suite("Profile avatar collapse")
struct ChatInfoAvatarCollapseTests {
    /// Measured in the simulator: status bar inset, the Island's lower edge and the flat half of that edge.
    /// 59 is iPhone 14 Pro to 16 Plus, 62 is 16 Pro to 18 Pro Max (whose Island is narrower), 68 is iPhone Air.
    private static let islands: [(inset: CGFloat, edge: CGFloat, flatHalf: CGFloat)] = [
        (59, 48, 44), (62, 50.67, 29), (68, 56.67, 46),
    ]
    private static let navigationBar: CGFloat = 54

    private static func motion(_ offset: CGFloat, inset: CGFloat, reduceMotion: Bool = false) -> ChatInfoAvatarMotion {
        ChatInfoAvatarMotion(
            offset: offset,
            statusBarInset: inset,
            contentInset: inset + self.navigationBar,
            reduceMotion: reduceMotion)
    }

    @Test func `the bridge starts behind every Island and ends inside it`() throws {
        for island in Self.islands {
            let edge = try #require(Self.motion(0, inset: island.inset).islandEdge)
            let onScreen = edge + island.inset + Self.navigationBar
            #expect(onScreen < island.edge && onScreen > island.edge - 2)

            var joined = false
            for offset in stride(from: CGFloat(0), through: 110, by: 0.5) {
                let motion = Self.motion(offset, inset: island.inset)
                let bridge = ChatInfoAvatarBridge(motion: motion, midX: 200)
                #expect(bridge.reach < island.flatHalf)
                let touches = bridge.avatar.boundingRect.minY < edge
                #expect(touches || !joined, "The bridge broke at \(offset)")
                #expect(!touches || bridge.islandTip.isEmpty)
                joined = joined || touches
            }
            #expect(joined)
            // The page's title takes the avatar's place in the bar at 102.
            #expect(Self.motion(102, inset: island.inset).opacity == 0)
        }
    }

    @Test func `without an Island the avatar shrinks and with Reduce Motion it only fades`() {
        for inset: CGFloat in [0, 20, 24, 32, 47, 50] {
            let motion = Self.motion(50, inset: inset)
            #expect(motion.islandEdge == nil)
            #expect(motion.diameter < ChatInfoAvatarMotion.size)
            #expect(motion.center - motion.diameter / 2 == Self.motion(0, inset: inset).center - 52)
            #expect(Self.motion(102, inset: inset).opacity == 0)
        }
        let reduced = Self.motion(50, inset: 62, reduceMotion: true)
        #expect(reduced.islandEdge == nil)
        #expect(reduced.diameter == ChatInfoAvatarMotion.size)
        #expect(reduced.opacity < 1)
    }

    @Test func `pulling the page down moves the avatar without shrinking it`() {
        let motion = Self.motion(-40, inset: 62)
        #expect(motion.center == 40)
        #expect(motion.diameter == ChatInfoAvatarMotion.size)
        #expect(ChatInfoAvatarBridge(motion: motion, midX: 200).reach == 0)
    }
}
