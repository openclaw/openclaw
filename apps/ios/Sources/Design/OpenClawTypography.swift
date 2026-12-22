import CoreText
import SwiftUI
import UIKit

enum OpenClawType {
    // MARK: - Display — Red Hat Display

    static var title1: Font {
        scaledVariable(.display, weight: Display.heavyTitle, size: 34, relativeTo: .largeTitle)
    }

    static var title2: Font {
        scaledVariable(.display, weight: Display.heavyTitle, size: 28, relativeTo: .title1)
    }

    static var title3: Font {
        scaledVariable(.display, weight: Display.opticalBold, size: 22, relativeTo: .title2)
    }

    static var title3SemiBold: Font {
        scaledVariable(.display, weight: Display.opticalSemiBold, size: 22, relativeTo: .title2)
    }

    static var headline: Font {
        scaledVariable(.display, weight: Display.opticalSemiBold, size: 17, relativeTo: .headline)
    }

    static var headlineBold: Font {
        scaledVariable(.display, weight: Display.opticalBold, size: 17, relativeTo: .headline)
    }

    // MARK: - Body — Inter

    static var body: Font {
        scaledVariable(.body, weight: Body.regular, size: 17, relativeTo: .body)
    }

    static var callout: Font {
        scaledVariable(.body, weight: Body.regular, size: 16, relativeTo: .callout)
    }

    static var subhead: Font {
        scaledVariable(.body, weight: Body.regular, size: 15, relativeTo: .subheadline)
    }

    static var subheadMedium: Font {
        scaledVariable(.body, weight: Body.medium, size: 15, relativeTo: .subheadline)
    }

    static var subheadSemiBold: Font {
        scaledVariable(.display, weight: Display.opticalSemiBold, size: subheadSize, relativeTo: .subheadline)
    }

    /// `subheadSemiBold` for names that get hard to read at the smallest text sizes. Below the default
    /// text size the name grows by `points`, but never past its size at the default; from the default
    /// up, including the accessibility sizes, it matches `subheadSemiBold`.
    static func subheadSemiBold(growingBelowDefaultBy points: CGFloat) -> Font {
        Font(self.subheadSemiBoldUIFont(growingBelowDefaultBy: points))
    }

    static func subheadSemiBoldUIFont(growingBelowDefaultBy points: CGFloat) -> UIFont {
        let font = self.scaledVariableUIFont(
            .display, weight: Display.opticalSemiBold, size: Self.subheadSize, relativeTo: .subheadline)
        // UIFontMetrics returns the base size at the default category, so the cap is that size.
        guard font.pointSize < Self.subheadSize else { return font }
        return font.withSize(min(font.pointSize + points, Self.subheadSize))
    }

    static var subheadBold: Font {
        scaledVariable(.display, weight: Display.opticalBold, size: 15, relativeTo: .subheadline)
    }

    static var footnote: Font {
        scaledVariable(.body, weight: Body.regular, size: 13, relativeTo: .footnote)
    }

    static var footnoteMedium: Font {
        scaledVariable(.body, weight: Body.medium, size: 13, relativeTo: .footnote)
    }

    static var footnoteSemiBold: Font {
        scaledVariable(.body, weight: Body.semiBold, size: 13, relativeTo: .footnote)
    }

    static var caption: Font {
        scaledVariable(.body, weight: Body.regular, size: 12, relativeTo: .caption1)
    }

    static var captionMedium: Font {
        scaledVariable(.body, weight: Body.medium, size: 12, relativeTo: .caption1)
    }

    static var captionSemiBold: Font {
        scaledVariable(.body, weight: Body.semiBold, size: 12, relativeTo: .caption1)
    }

    static var captionBold: Font {
        scaledVariable(.body, weight: Body.bold, size: 12, relativeTo: .caption1)
    }

    static func avatar(size: CGFloat) -> Font {
        self.scaledVariable(.body, weight: Body.bold, size: size, relativeTo: .caption1)
    }

    static var caption2: Font {
        scaledVariable(.body, weight: Body.regular, size: 11, relativeTo: .caption2)
    }

    static var caption2Medium: Font {
        self.caption2Medium(compatibleWith: .current)
    }

    static func caption2Medium(compatibleWith traits: UITraitCollection) -> Font {
        Font(self.scaledVariableUIFont(
            .body,
            weight: Body.medium,
            size: 11,
            relativeTo: .caption2,
            compatibleWith: traits))
    }

    static var caption2SemiBold: Font {
        scaledVariable(.body, weight: Body.semiBold, size: 11, relativeTo: .caption2)
    }

    static var caption2Bold: Font {
        scaledVariable(.display, weight: Display.opticalBold, size: 11, relativeTo: .caption2)
    }

    static var title2SemiBold: Font {
        scaledVariable(.display, weight: Display.opticalSemiBold, size: 28, relativeTo: .title1)
    }

    // MARK: - Mono — JetBrains Mono

    static var mono: Font {
        scaledFont(name: Mono.regular, size: 14, relativeTo: .body)
    }

    static var monoSmall: Font {
        scaledFont(name: Mono.regular, size: 12, relativeTo: .caption1)
    }

    static var monoSmallMedium: Font {
        scaledFont(name: Mono.medium, size: 12, relativeTo: .caption1)
    }

    static var monoFootnote: Font {
        scaledFont(name: Mono.regular, size: 13, relativeTo: .footnote)
    }

    /// PostScript names for bundled fonts. Keep aligned with `UIAppFonts` in `project.yml`.
    static let registeredPostScriptNames: [String] = [
        Display.postScriptName,
        Body.postScriptName,
        Body.italicPostScriptName,
        Mono.regular,
        Mono.medium,
        Mono.semiBold,
    ]

    @MainActor
    static func installUIKitAppearance() {
        self.applyUIKitAppearance(self.makeUIKitAppearanceFonts())
    }

    @MainActor
    static func refreshUIKitAppearance(in windows: [UIWindow]) {
        let fonts = self.makeUIKitAppearanceFonts()
        self.applyUIKitAppearance(fonts)
        for window in windows {
            self.applyUIKitTypography(fonts, to: window)
        }
    }

    private static func makeUIKitAppearanceFonts() -> UIKitAppearanceFonts {
        UIKitAppearanceFonts(
            inlineNavigationTitleFont: self.scaledVariableUIFont(
                .display,
                weight: Display.opticalSemiBold,
                size: 17,
                relativeTo: .headline,
                maximumPointSize: 22),
            largeNavigationTitleFont: self.scaledVariableUIFont(
                .display,
                weight: Display.heavyTitle,
                size: 34,
                relativeTo: .largeTitle,
                maximumPointSize: 44),
            tabBarNormalFont: self.scaledVariableUIFont(
                .body,
                weight: Body.medium,
                size: 11,
                relativeTo: .caption2,
                maximumPointSize: 13),
            tabBarSelectedFont: self.scaledVariableUIFont(
                .body,
                weight: Body.semiBold,
                size: 11,
                relativeTo: .caption2,
                maximumPointSize: 13),
            segmentedNormalFont: self.scaledVariableUIFont(
                .body,
                weight: Body.medium,
                size: 13,
                relativeTo: .footnote,
                maximumPointSize: 16),
            segmentedSelectedFont: self.scaledVariableUIFont(
                .body,
                weight: Body.semiBold,
                size: 13,
                relativeTo: .footnote,
                maximumPointSize: 16),
            barButtonFont: self.scaledVariableUIFont(
                .body,
                weight: Body.semiBold,
                size: 17,
                relativeTo: .body,
                maximumPointSize: 22),
            disabledBarButtonFont: self.scaledVariableUIFont(
                .body,
                weight: Body.regular,
                size: 17,
                relativeTo: .body,
                maximumPointSize: 22),
            textInputFont: self.scaledVariableUIFont(
                .body,
                weight: Body.regular,
                size: 17,
                relativeTo: .body,
                maximumPointSize: 22))
    }

    @MainActor
    private static func applyUIKitAppearance(_ fonts: UIKitAppearanceFonts) {
        let navigationBar = UINavigationBar.appearance()
        self.applyNavigationBarTitleAttributes(fonts, to: navigationBar)

        let tabBarItem = UITabBarItem.appearance()
        self.applyTabBarItemAttributes(fonts, to: tabBarItem)

        let segmentedControl = UISegmentedControl.appearance()
        self.applySegmentedControlAttributes(fonts, to: segmentedControl)

        let barButtonItem = UIBarButtonItem.appearance()
        self.applyBarButtonItemAttributes(fonts, to: barButtonItem)

        UITextField.appearance().font = fonts.textInputFont
        UITextView.appearance().font = fonts.textInputFont
        UISearchTextField.appearance().font = fonts.textInputFont
    }

    @MainActor
    private static func applyUIKitTypography(_ fonts: UIKitAppearanceFonts, to view: UIView) {
        switch view {
        case let navigationBar as UINavigationBar:
            self.applyNavigationBarTitleAttributes(fonts, to: navigationBar)
            for item in navigationBar.items ?? [] {
                self.applyNavigationItemBarButtonAttributes(fonts, to: item)
            }
            if let topItem = navigationBar.topItem {
                self.applyNavigationItemBarButtonAttributes(fonts, to: topItem)
            }
        case let tabBar as UITabBar:
            tabBar.items?.forEach { self.applyTabBarItemAttributes(fonts, to: $0) }
        case let segmentedControl as UISegmentedControl:
            self.applySegmentedControlAttributes(fonts, to: segmentedControl)
        case let toolbar as UIToolbar:
            toolbar.items?.forEach { self.applyBarButtonItemAttributes(fonts, to: $0) }
        case let searchTextField as UISearchTextField:
            searchTextField.font = fonts.textInputFont
        default:
            break
        }

        for subview in view.subviews {
            self.applyUIKitTypography(fonts, to: subview)
        }
    }

    @MainActor
    private static func applyNavigationBarTitleAttributes(
        _ fonts: UIKitAppearanceFonts,
        to navigationBar: UINavigationBar)
    {
        var titleAttributes = navigationBar.titleTextAttributes ?? [:]
        titleAttributes[.font] = fonts.inlineNavigationTitleFont
        navigationBar.titleTextAttributes = titleAttributes

        var largeTitleAttributes = navigationBar.largeTitleTextAttributes ?? [:]
        largeTitleAttributes[.font] = fonts.largeNavigationTitleFont
        navigationBar.largeTitleTextAttributes = largeTitleAttributes
    }

    @MainActor
    private static func applyTabBarItemAttributes(_ fonts: UIKitAppearanceFonts, to tabBarItem: UITabBarItem) {
        tabBarItem.setTitleTextAttributes([.font: fonts.tabBarNormalFont], for: .normal)
        tabBarItem.setTitleTextAttributes([.font: fonts.tabBarSelectedFont], for: .selected)
    }

    @MainActor
    private static func applySegmentedControlAttributes(
        _ fonts: UIKitAppearanceFonts,
        to segmentedControl: UISegmentedControl)
    {
        segmentedControl.setTitleTextAttributes([.font: fonts.segmentedNormalFont], for: .normal)
        segmentedControl.setTitleTextAttributes([.font: fonts.segmentedSelectedFont], for: .selected)
    }

    @MainActor
    private static func applyBarButtonItemAttributes(_ fonts: UIKitAppearanceFonts, to barButtonItem: UIBarButtonItem) {
        barButtonItem.setTitleTextAttributes([.font: fonts.barButtonFont], for: .normal)
        barButtonItem.setTitleTextAttributes([.font: fonts.barButtonFont], for: .highlighted)
        barButtonItem.setTitleTextAttributes([.font: fonts.barButtonFont], for: .selected)
        barButtonItem.setTitleTextAttributes([.font: fonts.disabledBarButtonFont], for: .disabled)
    }

    @MainActor
    private static func applyNavigationItemBarButtonAttributes(
        _ fonts: UIKitAppearanceFonts,
        to item: UINavigationItem)
    {
        let barButtonItems = [
            item.backBarButtonItem,
            item.leftBarButtonItem,
            item.rightBarButtonItem,
        ] + (item.leftBarButtonItems ?? []) + (item.rightBarButtonItems ?? [])
        barButtonItems.compactMap(\.self).forEach { self.applyBarButtonItemAttributes(fonts, to: $0) }
    }

    private struct UIKitAppearanceFonts {
        let inlineNavigationTitleFont: UIFont
        let largeNavigationTitleFont: UIFont
        let tabBarNormalFont: UIFont
        let tabBarSelectedFont: UIFont
        let segmentedNormalFont: UIFont
        let segmentedSelectedFont: UIFont
        let barButtonFont: UIFont
        let disabledBarButtonFont: UIFont
        let textInputFont: UIFont
    }

    private static let subheadSize: CGFloat = 15

    private enum Display {
        static let postScriptName = "RedHatDisplay-Regular"
        static let opticalSemiBold: CGFloat = 650
        static let opticalBold: CGFloat = 750
        static let heavyTitle: CGFloat = 800
    }

    private enum Body {
        static let postScriptName = "Inter-Regular"
        static let italicPostScriptName = "Inter-Italic"
        static let regular: CGFloat = 400
        static let medium: CGFloat = 500
        static let semiBold: CGFloat = 600
        static let bold: CGFloat = 700
    }

    private enum Mono {
        static let regular = "JetBrainsMono-Regular"
        static let medium = "JetBrainsMono-Medium"
        static let semiBold = "JetBrainsMono-SemiBold"
    }

    private static let fontWeightAxis = NSNumber(value: 2_003_265_652) // "wght"
    private static let opticalSizeAxis = NSNumber(value: 1_869_640_570) // "opsz"

    private static func scaledVariable(
        _ family: VariableFont,
        weight: CGFloat,
        size: CGFloat,
        relativeTo textStyle: UIFont.TextStyle) -> Font
    {
        Font(self.scaledVariableUIFont(family, weight: weight, size: size, relativeTo: textStyle))
    }

    private enum VariableFont { case display, body }

    private static func scaledVariableUIFont(
        _ family: VariableFont,
        weight: CGFloat,
        size: CGFloat,
        relativeTo textStyle: UIFont.TextStyle,
        maximumPointSize: CGFloat? = nil,
        compatibleWith traits: UITraitCollection = .current) -> UIFont
    {
        // The scale follows Dynamic Type; weight and family include every variable-font axis below.
        let category = traits.preferredContentSizeCategory.rawValue
        let key = "\(family)|\(weight)|\(size)|\(textStyle.rawValue)|\(maximumPointSize ?? 0)|\(category)" as NSString
        if let font = self.scaledFontCache.object(forKey: key) { return font }
        let font = self.makeScaledVariableUIFont(
            family,
            weight: weight,
            size: size,
            relativeTo: textStyle,
            maximumPointSize: maximumPointSize,
            compatibleWith: traits)
        self.scaledFontCache.setObject(font, forKey: key)
        return font
    }

    /// NSCache is thread-safe and releases fonts under memory pressure.
    private nonisolated(unsafe) static let scaledFontCache: NSCache<NSString, UIFont> = {
        let cache = NSCache<NSString, UIFont>()
        cache.countLimit = 128
        return cache
    }()

    private static let displayFaceAvailable = UIFont(name: Display.postScriptName, size: 17) != nil
    private static let bodyFaceAvailable = UIFont(name: Body.postScriptName, size: 17) != nil

    private static func makeScaledVariableUIFont(
        _ family: VariableFont,
        weight: CGFloat,
        size: CGFloat,
        relativeTo textStyle: UIFont.TextStyle,
        maximumPointSize: CGFloat?,
        compatibleWith traits: UITraitCollection) -> UIFont
    {
        let name = family == .display ? Display.postScriptName : Body.postScriptName
        var variations = [self.fontWeightAxis: weight]
        if family == .body {
            variations[self.opticalSizeAxis] = min(max(size, 14), 32)
        }
        let faceAvailable = family == .display ? self.displayFaceAvailable : self.bodyFaceAvailable
        guard faceAvailable else {
            let fallback = UIFont.systemFont(ofSize: size)
            return self.scaledUIFont(
                fallback,
                relativeTo: textStyle,
                maximumPointSize: maximumPointSize,
                compatibleWith: traits)
        }

        let descriptor = UIFontDescriptor(fontAttributes: [
            .name: name,
            kCTFontVariationAttribute as UIFontDescriptor.AttributeName: variations,
        ])
        let base = UIFont(descriptor: descriptor, size: size)
        return self.scaledUIFont(
            base,
            relativeTo: textStyle,
            maximumPointSize: maximumPointSize,
            compatibleWith: traits)
    }

    private static func scaledFont(
        name: String,
        size: CGFloat,
        relativeTo textStyle: UIFont.TextStyle) -> Font
    {
        let base = UIFont(name: name, size: size) ?? UIFont.systemFont(ofSize: size)
        let scaled = UIFontMetrics(forTextStyle: textStyle).scaledFont(for: base)
        return Font(scaled)
    }

    private static func scaledUIFont(
        _ base: UIFont,
        relativeTo textStyle: UIFont.TextStyle,
        maximumPointSize: CGFloat?,
        compatibleWith traits: UITraitCollection) -> UIFont
    {
        let metrics = UIFontMetrics(forTextStyle: textStyle)
        if let maximumPointSize {
            return metrics.scaledFont(
                for: base, maximumPointSize: maximumPointSize, compatibleWith: traits)
        }
        return metrics.scaledFont(for: base, compatibleWith: traits)
    }
}
