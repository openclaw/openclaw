import SwiftUI

#if os(iOS)

public struct OpenClawFloatingAction: ViewModifier {
    public enum Shape: Sendable {
        case capsule
        case circle
    }

    let shape: Shape
    let isProminent: Bool

    public func body(content: Content) -> some View {
        Group {
            if #available(iOS 26, *) {
                if self.isProminent {
                    content.buttonStyle(.glassProminent)
                        .tint(OpenClawChatTheme.prominentFill)
                        .foregroundStyle(OpenClawChatTheme.prominentForeground)
                } else {
                    content.buttonStyle(.glass)
                }
            } else {
                if self.isProminent {
                    content.buttonStyle(.borderedProminent)
                        .tint(OpenClawChatTheme.prominentFill)
                        .foregroundStyle(OpenClawChatTheme.prominentForeground)
                } else {
                    content.buttonStyle(.bordered)
                }
            }
        }
        .font(OpenClawChatTypography.body(size: 17, weight: .medium, relativeTo: .body))
        .controlSize(.large)
        .buttonBorderShape(self.shape == .circle ? .circle : .capsule)
    }
}

extension View {
    public func openClawFloatingAction(
        _ shape: OpenClawFloatingAction.Shape = .capsule,
        prominent: Bool = false) -> some View
    {
        self.modifier(OpenClawFloatingAction(shape: shape, isProminent: prominent))
    }
}

#endif
