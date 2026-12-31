import SwiftUI

/// The drawer follows the app appearance and the Control UI theme.
enum OpenClawSidebarPalette {
    static var background: Color {
        OpenClawBrand.sidebarSurface
    }

    static var elevated: Color {
        OpenClawBrand.surfaceRaised
    }

    static var selection: Color {
        OpenClawBrand.selection
    }

    static var text: Color {
        OpenClawBrand.text
    }

    static var textStrong: Color {
        OpenClawBrand.textStrong
    }

    static var muted: Color {
        OpenClawBrand.textSecondary
    }

    static var accent: Color {
        OpenClawBrand.accent
    }

    static var hairline: Color {
        OpenClawBrand.border
    }
}
