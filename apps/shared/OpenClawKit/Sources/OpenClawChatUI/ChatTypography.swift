import Foundation
import SwiftUI
#if os(macOS)
import AppKit
#elseif os(iOS)
import CoreText
import UIKit
#endif

public enum OpenClawChatTypography {
    /// Initials and overflow counts are artwork inside fixed-size discs, not Dynamic Type labels.
    public static func avatarMark(diameter: CGFloat, fraction: CGFloat = 0.4) -> Font {
        .system(size: diameter * fraction, weight: .semibold)
    }

    static let composerGlyph = Font.system(size: 15, weight: .medium)
    /// The composer microphone symbols are drawn so this size and weight give the outline mic its
    /// intended 1.7 pt stroke; Stop shares the regular weight and keeps its square beside it.
    static let composerMicGlyph = Font.system(size: 15, weight: .regular)
    static let composerStopGlyph = Font.system(size: 16, weight: .regular)
    static let composerChevronGlyph = Font.system(size: 8, weight: .medium)
    static let composerAttachmentGlyph = Font.system(size: 17, weight: .medium)
    static let composerPrimaryGlyph = Font.system(size: 17, weight: .semibold)

    #if os(iOS)
    static var codeReaderFont: UIFont {
        let font = UIFont(name: self.monoPostScriptName, size: 13) ?? .monospacedSystemFont(
            ofSize: 13,
            weight: .regular)
        return UIFontMetrics(forTextStyle: .body).scaledFont(for: font)
    }

    static let phoneSlashCommand = mono(size: 14, weight: .medium, relativeTo: .subheadline)
    #endif

    /// Chat text reads at the system text styles, like Messages: body is 17 pt at the default Dynamic
    /// Type size and follows every setting, up and down. Each role names its style; `readable` keeps a
    /// size from rendering under 11 pt at the smallest setting.
    static let bodySize: CGFloat = 17
    /// Messages and tool rows share a reading size without changing the composer or sheets.
    static let transcriptBodySize: CGFloat = 15

    /// The iPhone transcript's reading scale: every ratio and gap a rendered message uses, in one place.
    /// Ratios are multiples of the prose point size; gaps are points at `transcriptBodySize` and grow
    /// with the prose.
    enum Reading {
        /// Baseline to baseline for message prose. A phone line holds about 46 characters, which
        /// reads best near 1.5; Inter alone sets 1.21.
        static let lineHeight: CGFloat = 1.47
        static let proseNaturalLineHeight: CGFloat = 1.21
        /// JetBrains Mono at this size matches Inter's x-height and natural line height, so a line
        /// holding code is no taller than the lines around it.
        static let inlineCode: CGFloat = 0.92
        /// Block code sits a step under the prose; its glyphs are half again as wide.
        static func codeBlock(isAnswer: Bool) -> (scale: CGFloat, lineSpacing: CGFloat) {
            isAnswer ? (14 / transcriptBodySize, 0.11) : (0.8, 0.18)
        }

        static let paragraphGap: CGFloat = 12
        /// A heading belongs to what follows it: more space above than below.
        static let aboveMajorHeading: CGFloat = 24
        static let belowMajorHeading: CGFloat = 8
        static let aboveMinorHeading: CGFloat = 20
        static let belowMinorHeading: CGFloat = 6
        static let ruleGap: CGFloat = 16
        static let cardPadding: CGFloat = 12
        /// Bullets, numbers and struck text step back so the rest of the line leads.
        static let quietInkOpacity = 0.62
        static let linkUnderlineOpacity = 0.35
        /// Inline code sits on a fill that reaches this far past its glyphs, in prose ems.
        static let inlineCodeInset: CGFloat = 0.27
        static let inlineCodeRadius: CGFloat = 5
        static let quoteRuleWidth: CGFloat = 3
        static let disclosureRuleWidth: CGFloat = 1.5
    }

    static var transcriptBody: Font {
        body(size: self.transcriptBodySize, weight: .regular, relativeTo: .body)
    }

    #if os(iOS)
    /// SF Symbol glyphs in the composer and the talk banner still draw at the compact size that chat
    /// text used before it moved to the system styles; text never goes through this.
    private static let glyphScale: CGFloat = 13.5 / 17.0
    #else
    private static let glyphScale: CGFloat = 1
    #endif

    static func scaled(_ size: CGFloat) -> CGFloat {
        max(size * self.glyphScale, min(size, 11))
    }

    #if os(iOS)
    /// Nothing renders under 11 pt. A custom font follows `relativeTo:` along UIFontMetrics' curve for
    /// custom fonts, which takes 12 pt caption text to 10 pt at the three smallest settings; a role that
    /// would land under 11 there scales with caption2 instead, whose curve never shrinks.
    static func readable(
        _ size: CGFloat,
        relativeTo textStyle: Font.TextStyle) -> (size: CGFloat, relativeTo: Font.TextStyle)
    {
        let size = max(size, 11)
        let smallest = UIFontMetrics(forTextStyle: textStyle.uiTextStyle).scaledValue(
            for: size,
            compatibleWith: UITraitCollection(preferredContentSizeCategory: .extraSmall))
        return (size, smallest >= 11 ? textStyle : .caption2)
    }

    private static func custom(_ name: String, size: CGFloat, relativeTo textStyle: Font.TextStyle) -> Font {
        let readable = self.readable(size, relativeTo: textStyle)
        return Font.custom(name, size: readable.size, relativeTo: readable.relativeTo)
    }
    #endif

    public static var headline: Font {
        display(size: 17, weight: .semibold, relativeTo: .headline)
    }

    static func heading(level: Int, transcript: Bool = false) -> Font {
        let spec = self.headingSpec(level: level, transcript: transcript)
        return spec.isDisplay
            ? self.display(size: spec.size, weight: spec.weight, relativeTo: spec.relativeTo)
            : self.body(size: spec.size, weight: spec.weight, relativeTo: spec.relativeTo)
    }

    struct HeadingSpec {
        let size: CGFloat
        let weight: Font.Weight
        let relativeTo: Font.TextStyle
        let isDisplay: Bool
    }

    static func headingSpec(level: Int, transcript: Bool = false) -> HeadingSpec {
        if transcript {
            let scale = self.transcriptBodySize / self.bodySize
            return switch level {
            case 1: HeadingSpec(size: 28 * scale, weight: .heavy, relativeTo: .title2, isDisplay: true)
            case 2: HeadingSpec(size: 22 * scale, weight: .bold, relativeTo: .title3, isDisplay: true)
            case 3: HeadingSpec(size: 17 * scale, weight: .semibold, relativeTo: .headline, isDisplay: true)
            default: HeadingSpec(size: self.transcriptBodySize, weight: .semibold, relativeTo: .body, isDisplay: false)
            }
        }
        return switch level {
        case 1:
            HeadingSpec(size: 24, weight: .bold, relativeTo: .title2, isDisplay: true)
        case 2:
            HeadingSpec(size: 21, weight: .bold, relativeTo: .title3, isDisplay: true)
        case 3:
            HeadingSpec(size: 19, weight: .semibold, relativeTo: .headline, isDisplay: true)
        case 4:
            HeadingSpec(size: 17, weight: .semibold, relativeTo: .body, isDisplay: false)
        case 5:
            HeadingSpec(size: 16, weight: .semibold, relativeTo: .callout, isDisplay: false)
        default:
            HeadingSpec(size: 15, weight: .semibold, relativeTo: .subheadline, isDisplay: false)
        }
    }

    #if os(iOS)
    /// Code inside a sentence set at `size`.
    static func inlineCode(
        inTextOfSize size: CGFloat,
        weight: Font.Weight = .regular,
        relativeTo textStyle: Font.TextStyle) -> Font
    {
        self.mono(size: size * Reading.inlineCode, weight: weight, relativeTo: textStyle)
    }
    #endif

    static var callout: Font {
        body(size: 16, weight: .regular, relativeTo: .callout)
    }

    static var body: Font {
        body(size: self.bodySize, weight: .regular, relativeTo: .body)
    }

    static var formControl: Font {
        #if os(macOS)
        OpenClawChatTypography.body(size: 13, weight: .regular, relativeTo: .body)
        #else
        OpenClawChatTypography.body
        #endif
    }

    #if os(iOS)
    static var mentionUIFont: UIFont {
        let body = self.bodyUIFont
        let descriptor = body.fontDescriptor.addingAttributes([
            kCTFontVariationAttribute as UIFontDescriptor.AttributeName: [NSNumber(value: 2_003_265_652): 600],
        ])
        return UIFont(descriptor: descriptor, size: body.pointSize)
    }

    static var bodyUIFont: UIFont {
        let base = UIFont(name: self.bodyPostScriptName, size: self.bodySize) ??
            UIFont.systemFont(ofSize: self.bodySize)
        return UIFontMetrics(forTextStyle: .body).scaledFont(for: base)
    }
    #endif

    static var footnote: Font {
        body(size: 13, weight: .regular, relativeTo: .footnote)
    }

    static var footnoteSemiBold: Font {
        body(size: 13, weight: .semibold, relativeTo: .footnote)
    }

    public static var caption: Font {
        body(size: 12, weight: .regular, relativeTo: .caption)
    }

    static var captionSemiBold: Font {
        body(size: 12, weight: .semibold, relativeTo: .caption)
    }

    static var caption2: Font {
        body(size: 11, weight: .regular, relativeTo: .caption2)
    }

    /// The reactions pill: emoji at footnote, the total at caption, so the pill keeps one height.
    static var reactionEmoji: Font {
        body(size: 13, weight: .regular, relativeTo: .footnote)
    }

    static var reactionCount: Font {
        body(size: 12, weight: .medium, relativeTo: .caption)
    }

    static func avatar(size: CGFloat) -> Font {
        self.body(size: size, weight: .bold, relativeTo: .caption)
    }

    static func body(size: CGFloat, weight: Font.Weight, relativeTo textStyle: Font.TextStyle) -> Font {
        #if os(iOS)
        self.custom(self.bodyPostScriptName, size: size, relativeTo: textStyle).weight(weight)
        #elseif os(macOS)
        Font.custom(self.macSystemFontName(size: size), size: size, relativeTo: textStyle).weight(weight)
        #else
        Font.system(size: size, weight: weight)
        #endif
    }

    #if os(iOS)
    /// A sheet of settings reads at the app's Settings sizes, not the transcript's. Inter is a
    /// variable font and `Font.custom` leaves its optical size at 14 pt, so these set both axes.
    static var settingsBody: Font {
        settings(size: 17, weight: 400, relativeTo: .body)
    }

    static var settingsSubhead: Font {
        settings(size: 15, weight: 400, relativeTo: .subheadline)
    }

    static var settingsFootnote: Font {
        settings(size: 13, weight: 400, relativeTo: .footnote)
    }

    static var settingsBodyEmphasized: Font {
        settings(size: 17, weight: 500, relativeTo: .body)
    }

    static var settingsControl: Font {
        settings(size: 15, weight: 500, relativeTo: .subheadline)
    }

    static var settingsSectionHeader: Font {
        settings(size: 12, weight: 600, relativeTo: .caption1)
    }

    private static func settings(size: CGFloat, weight: CGFloat, relativeTo textStyle: UIFont.TextStyle) -> Font {
        guard UIFont(name: self.bodyPostScriptName, size: size) != nil else {
            return Font(UIFontMetrics(forTextStyle: textStyle).scaledFont(for: .systemFont(ofSize: size)))
        }
        let descriptor = UIFontDescriptor(fontAttributes: [
            .name: self.bodyPostScriptName,
            kCTFontVariationAttribute as UIFontDescriptor.AttributeName: [
                NSNumber(value: 2_003_265_652): weight, // "wght"
                NSNumber(value: 1_869_640_570): min(max(size, 14), 32), // "opsz"
            ],
        ])
        return Font(UIFontMetrics(forTextStyle: textStyle).scaledFont(for: UIFont(descriptor: descriptor, size: size)))
    }
    #endif

    static func display(size: CGFloat, weight: Font.Weight, relativeTo textStyle: Font.TextStyle) -> Font {
        #if os(iOS)
        self.custom(self.displayPostScriptName, size: size, relativeTo: textStyle).weight(weight)
        #elseif os(macOS)
        Font.custom(self.macSystemFontName(size: size), size: size, relativeTo: textStyle).weight(weight)
        #else
        Font.system(size: size, weight: weight)
        #endif
    }

    static func mono(size: CGFloat, weight: Font.Weight = .regular, relativeTo textStyle: Font.TextStyle) -> Font {
        #if os(iOS)
        let name = weight == .semibold ? Self.monoSemiBoldPostScriptName : Self.monoPostScriptName
        return Self.custom(name, size: size, relativeTo: textStyle)
        #elseif os(macOS)
        return Font.custom(self.macMonospacedSystemFontName(size: size), size: size, relativeTo: textStyle)
            .weight(weight)
        #else
        return Font.system(size: size, weight: weight, design: .monospaced)
        #endif
    }

    private static let displayPostScriptName = "RedHatDisplay-Regular"
    private static let bodyPostScriptName = "Inter-Regular"
    private static let monoPostScriptName = "JetBrainsMono-Regular"
    private static let monoSemiBoldPostScriptName = "JetBrainsMono-SemiBold"

    #if os(macOS)
    /// Navigation badges retain the system constructor and contextual design.
    /// Using body here would alter font resolution and text-style scaling.
    static func navigationAvatar(size: CGFloat) -> Font {
        Font.system(size: size, weight: .medium)
    }

    private static func macSystemFontName(size: CGFloat) -> String {
        NSFont.systemFont(ofSize: size).fontName
    }

    private static func macMonospacedSystemFontName(size: CGFloat) -> String {
        NSFont.monospacedSystemFont(ofSize: size, weight: .regular).fontName
    }
    #endif
}

#if os(iOS)
extension Font.TextStyle {
    var uiTextStyle: UIFont.TextStyle {
        switch self {
        case .largeTitle: .largeTitle
        case .title: .title1
        case .title2: .title2
        case .title3: .title3
        case .headline: .headline
        case .subheadline: .subheadline
        case .callout: .callout
        case .footnote: .footnote
        case .caption: .caption1
        case .caption2: .caption2
        default: .body
        }
    }
}
#endif

extension View {
    /// UIKit takes context action ink from the presenting view, not the item label.
    func chatActionContextMenu(@ViewBuilder items: () -> some View) -> some View {
        self.contextMenu(menuItems: items)
            #if os(iOS)
                .tint(.primary)
            #endif
    }

    #if os(iOS)
    /// The same menu over a custom preview instead of the lifted view.
    func chatActionContextMenu(
        @ViewBuilder items: () -> some View,
        @ViewBuilder preview: () -> some View) -> some View
    {
        self.contextMenu(menuItems: items, preview: preview)
            .tint(.primary)
    }
    #endif
}

#if os(iOS)
private struct ChatMenuSymbol: View {
    @Environment(\.isEnabled) private var isEnabled
    let name: String

    var body: some View {
        if !self.isEnabled, let image = UIImage(systemName: self.name) {
            // A disabled UIAction dims its title but still tints template images as enabled.
            Image(uiImage: image.withTintColor(.tertiaryLabel, renderingMode: .alwaysOriginal))
        } else {
            Image(systemName: self.name)
        }
    }
}
#endif

func chatActionLabel(_ title: Text, systemImage: String) -> some View {
    Label {
        title.font(OpenClawChatTypography.body)
    } icon: {
        #if os(iOS)
        ChatMenuSymbol(name: systemImage)
        #else
        Image(systemName: systemImage)
        #endif
    }
}

func chatActionLabel(_ title: LocalizedStringKey, systemImage: String) -> some View {
    chatActionLabel(Text(title), systemImage: systemImage)
}
