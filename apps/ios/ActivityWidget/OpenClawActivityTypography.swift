import SwiftUI

/// Live Activity type. The widget and the Settings preview share it, so the preview matches the island.
enum OpenClawActivityType {
    /// The session title or the agent's name above the line.
    static var caption: Font {
        body(size: 13, relativeTo: .caption).weight(.semibold)
    }

    /// The current step.
    static var line: Font {
        body(size: 17, relativeTo: .subheadline).weight(.semibold)
    }

    /// The start of the agent's reply.
    static var reply: Font {
        body(size: 15, relativeTo: .subheadline)
    }

    /// The command behind an approval.
    static var command: Font {
        .custom("JetBrainsMono-Medium", size: 15, relativeTo: .subheadline)
    }

    static var button: Font {
        body(size: 15, relativeTo: .subheadline).weight(.semibold)
    }

    /// Two letters on the avatar when the agent has no image.
    static func badge(size: CGFloat) -> Font {
        self.display(size: size, weight: .bold)
    }

    /// The Lock Screen clock in the Settings preview.
    static func clock(size: CGFloat) -> Font {
        self.display(size: size, weight: .semibold)
    }

    static func symbol(size: CGFloat, weight: Font.Weight) -> Font {
        .system(size: size, weight: weight)
    }

    private static func display(size: CGFloat, weight: Font.Weight) -> Font {
        .custom("RedHatDisplay-Regular", size: size, relativeTo: .subheadline).weight(weight)
    }

    private static func body(size: CGFloat, relativeTo style: Font.TextStyle) -> Font {
        .custom("Inter-Regular", size: size, relativeTo: style)
    }
}
