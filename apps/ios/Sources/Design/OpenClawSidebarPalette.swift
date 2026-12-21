import OpenClawKit
import SwiftUI

/// The drawer follows the app appearance and the native app palette.
enum OpenClawSidebarPalette {
    static let background = OpenClawBrand.sidebarSurface
    static let elevated = OpenClawBrand.surfaceRaised
    static let selection = OpenClawBrand.selection
    static let text = OpenClawBrand.text
    static let textStrong = OpenClawBrand.textStrong
    static let muted = OpenClawBrand.textSecondary
    // The fixed drawer surface can match an arbitrary profile accent.
    static let accent = Color(uiColor: OpenClawIOSBrand.accent)
    static let hairline = OpenClawBrand.border
}
