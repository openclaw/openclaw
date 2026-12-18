import SwiftUI

struct WatchMascot: View {
    enum Voice: Equatable {
        case idle, listening(Float), speaking(Float)
    }

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isLuminanceReduced) private var isLuminanceReduced

    let mood: OpenClawMascotMood
    let size: CGFloat
    var voice: Voice = .idle

    var body: some View {
        Group {
            if self.isLuminanceReduced {
                // Always-On display must stay static so the animation loop never consumes background power.
                OpenClawMascotCanvas(
                    pose: .staticPose(for: self.mood),
                    palette: .forScheme(self.colorScheme))
            } else {
                self.animatedMascot
            }
        }
        .frame(width: self.size, height: self.size)
        .accessibilityHidden(true)
    }

    private var animatedMascot: OpenClawMascotView {
        var mascot = OpenClawMascotView(mood: self.mood, minimumFrameInterval: 1.0 / 15.0)
        mascot.animatePose = { pose in
            switch self.voice {
            case let .speaking(level):
                let strength = CGFloat(min(1, level.squareRoot()))
                pose.mouthOpen = strength
                pose.leftClawDegrees -= strength * 16
                pose.rightClawDegrees += strength * 16
            case let .listening(level):
                let strength = CGFloat(min(1, level.squareRoot()))
                pose.antennaDegrees += strength * 9
                pose.bodyStretch += strength * 0.045
            case .idle:
                break
            }
        }
        return mascot
    }
}

func watchInboxMascotMood(
    hasSnapshot: Bool,
    hasApprovals: Bool,
    hasChats: Bool) -> OpenClawMascotMood
{
    if hasApprovals { return .attentive }
    if !hasSnapshot { return .thinking }
    if !hasChats { return .sleepy }
    return .idle
}
