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
            #expect(Self.motion(ChatInfoAvatarMotion.titleHandoff, inset: island.inset).opacity == 0)
        }
    }

    @Test func `without an Island the avatar shrinks below the status bar`() {
        for inset: CGFloat in [0, 20, 24, 32, 47, 50] {
            let motion = Self.motion(50, inset: inset)
            #expect(motion.islandEdge == nil)
            #expect(motion.diameter < ChatInfoAvatarMotion.size)
            #expect(motion.center - motion.diameter / 2 == Self.motion(0, inset: inset).center - 52)
            #expect(Self.motion(ChatInfoAvatarMotion.titleHandoff, inset: inset).opacity == 0)
        }
    }

    @Test func `with Reduce Motion the avatar fades in place`() {
        for inset: CGFloat in [20, 47, 62] {
            let rest = Self.motion(0, inset: inset, reduceMotion: true)
            let fading = Self.motion(12, inset: inset, reduceMotion: true)
            #expect(rest.opacity == 1)
            #expect(fading.opacity > 0.2 && fading.opacity < 0.8)
            #expect(fading.center == rest.center)
            #expect(fading.diameter == ChatInfoAvatarMotion.size)
            #expect(fading.islandEdge == nil)
            #expect(Self.motion(24, inset: inset, reduceMotion: true).opacity == 0)
        }
    }

    @Test func `the name leaves the page before the bar shows it`() {
        for handoff: CGFloat in [72, ChatInfoAvatarMotion.titleHandoff, 160] {
            #expect(ChatInfoAvatarMotion.titleOpacity(offset: -40, handoff: handoff) == 1)
            #expect(ChatInfoAvatarMotion.titleOpacity(offset: handoff - 20, handoff: handoff) == 1)
            #expect(ChatInfoAvatarMotion.titleOpacity(offset: handoff, handoff: handoff) == 0)
        }
        #expect(ChatInfoAvatarMotion.titleHandoff < ChatInfoAvatarMotion.size)
    }

    @Test func `a page that scrolls can always finish the collapse`() {
        for handoff: CGFloat in [72, ChatInfoAvatarMotion.titleHandoff, 160] {
            for content: CGFloat in [701, 750, 797, 900] {
                let room = ChatInfoAvatarMotion.missingScroll(content: content, visible: 700, handoff: handoff)
                #expect(content + room - 700 > handoff)
            }
            #expect(ChatInfoAvatarMotion.missingScroll(content: 700, visible: 700, handoff: handoff) == 0)
            #expect(ChatInfoAvatarMotion.missingScroll(content: 900, visible: 700, handoff: handoff) == 0)
            #expect(ChatInfoAvatarMotion.missingScroll(content: 700, visible: 0, handoff: handoff) == 0)
        }
    }

    @Test func `pulling the page down moves the avatar without shrinking it`() {
        let motion = Self.motion(-40, inset: 62)
        #expect(motion.center == 40)
        #expect(motion.diameter == ChatInfoAvatarMotion.size)
        #expect(ChatInfoAvatarBridge(motion: motion, midX: 200).reach == 0)
    }
}
