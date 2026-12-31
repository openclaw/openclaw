import OpenClawKit
import SwiftUI

/// The drawer follows the app appearance but keeps the native app palette in every Control UI theme.
enum OpenClawSidebarPalette {
    private static let colors = OpenClawThemeUIColors.native
    static let background = Color(uiColor: colors.sidebarSurface)
    static let elevated = Color(uiColor: colors.raisedSurface)
    static let selection = Color(uiColor: colors.selection)
    static let text = Color(uiColor: colors.text)
    static let textStrong = Color(uiColor: colors.strongText)
    static let muted = Color(uiColor: colors.secondaryText)
    static let accent = Color(uiColor: colors.accent)
    static let hairline = Color(uiColor: colors.border)
}
