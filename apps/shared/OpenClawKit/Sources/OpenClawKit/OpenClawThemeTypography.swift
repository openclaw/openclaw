import CoreGraphics
import Foundation
#if os(iOS)
import CoreText
import Synchronization
import UIKit
#endif

/// A font family the app can draw with: a bundled face, or the system font when `postScriptName` is nil.
public struct OpenClawFontFace: Hashable, Sendable {
    /// PostScript name of the face's default instance.
    public let postScriptName: String?
    /// Bundled font file (without `.ttf`) registered on first use; nil when `UIAppFonts` already registers it.
    let resource: String?
    /// The `wght` axis range of a variable face; nil for a static face.
    let weights: ClosedRange<CGFloat>?
    /// The `opsz` axis range, when the face tracks optical size.
    let opticalSizes: ClosedRange<CGFloat>?
    /// The `wght` value of the default instance, which `UIFont(name:size:)` draws.
    let defaultWeight: CGFloat

    public static let system = OpenClawFontFace(
        postScriptName: nil, resource: nil, weights: nil, opticalSizes: nil, defaultWeight: 400)
    public static let inter = OpenClawFontFace(
        postScriptName: "Inter-Regular", resource: nil, weights: 100...900, opticalSizes: 14...32, defaultWeight: 400)
    public static let redHatDisplay = OpenClawFontFace(
        postScriptName: "RedHatDisplay-Regular",
        resource: nil,
        weights: 300...900,
        opticalSizes: nil,
        defaultWeight: 400)
    public static let jetBrainsMono = OpenClawFontFace(
        postScriptName: "JetBrainsMono-Regular", resource: nil, weights: nil, opticalSizes: nil, defaultWeight: 400)

    public var isSystem: Bool {
        self.postScriptName == nil
    }

    /// The face's PostScript name, registering its bundled file first when needed.
    public var registeredPostScriptName: String? {
        #if os(iOS)
        if let resource { OpenClawFontRegistry.register(resource) }
        #endif
        return self.postScriptName
    }

    #if os(iOS)
    /// The face's regular instance at `size`, drawn as `UIFont(name:size:)` when that is already Regular.
    public func regularUIFont(size: CGFloat) -> UIFont {
        guard self.defaultWeight == 400, let name = self.registeredPostScriptName,
              let font = UIFont(name: name, size: size)
        else { return self.uiFont(weight: 400, size: size) }
        return font
    }

    /// An unscaled font at `size` and `weight` (a `wght` axis value), with optical size following the point size.
    public func uiFont(weight: CGFloat, size: CGFloat) -> UIFont {
        let system = UIFont.systemFont(ofSize: size, weight: Self.systemWeight(weight))
        guard let name = self.registeredPostScriptName, UIFont(name: name, size: size) != nil else { return system }
        guard let weights else {
            let staticName = self == .jetBrainsMono ? Self.jetBrainsMonoName(weight: weight) : name
            return UIFont(name: staticName, size: size) ?? system
        }
        var variations: [NSNumber: CGFloat] = [
            Self.weightAxis: min(max(weight, weights.lowerBound), weights.upperBound),
        ]
        if let opticalSizes {
            variations[Self.opticalSizeAxis] = min(max(size, opticalSizes.lowerBound), opticalSizes.upperBound)
        }
        let descriptor = UIFontDescriptor(fontAttributes: [
            .name: name,
            kCTFontVariationAttribute as UIFontDescriptor.AttributeName: variations,
        ])
        return UIFont(descriptor: descriptor, size: size)
    }

    private static let weightAxis = NSNumber(value: 2_003_265_652) // "wght"
    private static let opticalSizeAxis = NSNumber(value: 1_869_640_570) // "opsz"

    private static func jetBrainsMonoName(weight: CGFloat) -> String {
        switch weight {
        case ..<450: "JetBrainsMono-Regular"
        case ..<550: "JetBrainsMono-Medium"
        default: "JetBrainsMono-SemiBold"
        }
    }

    static func systemWeight(_ weight: CGFloat) -> UIFont.Weight {
        switch weight {
        case ..<150: .ultraLight
        case ..<250: .thin
        case ..<350: .light
        case ..<450: .regular
        case ..<550: .medium
        case ..<650: .semibold
        case ..<750: .bold
        case ..<850: .heavy
        default: .black
        }
    }
    #endif
}

/// The Control UI typeface choices (`ui.fontUi`, `ui.fontChat`), matching
/// `packages/gateway-protocol/src/schema/ui-appearance-typefaces.ts`.
public enum OpenClawTypeface: String, CaseIterable, Sendable {
    case instrumentSans = "instrument-sans"
    case geist
    case dmSans = "dm-sans"
    case ibmPlexSans = "ibm-plex-sans"
    case spaceGrotesk = "space-grotesk"
    case atkinsonHyperlegible = "atkinson-hyperlegible"
    case fraunces
    case lora
    case jetbrainsMono = "jetbrains-mono"
    case system

    public var face: OpenClawFontFace {
        switch self {
        case .instrumentSans: Self.bundled("InstrumentSans-Regular", "InstrumentSans[wdth,wght]", 400...700)
        case .geist: Self.bundled("Geist-Regular", "Geist[wght]", 100...900)
        case .dmSans: Self.bundled("DMSans-9ptRegular", "DMSans[opsz,wght]", 100...1000, optical: 9...40)
        case .ibmPlexSans: Self.bundled("IBMPlexSans-Regular", "IBMPlexSans[wdth,wght]", 100...700)
        case .spaceGrotesk: Self.bundled("SpaceGrotesk-Light", "SpaceGrotesk[wght]", 300...700, default: 300)
        case .atkinsonHyperlegible:
            Self.bundled("AtkinsonHyperlegibleNext-Regular", "AtkinsonHyperlegibleNext[wght]", 200...800)
        case .fraunces:
            Self.bundled(
                "Fraunces-9ptBlack",
                "Fraunces[SOFT,WONK,opsz,wght]",
                100...900,
                optical: 9...144,
                default: 900)
        case .lora: Self.bundled("Lora-Regular", "Lora[wght]", 400...700)
        case .jetbrainsMono: .jetBrainsMono
        case .system: .system
        }
    }

    private static func bundled(
        _ postScriptName: String,
        _ resource: String,
        _ weights: ClosedRange<CGFloat>,
        optical: ClosedRange<CGFloat>? = nil,
        default defaultWeight: CGFloat = 400) -> OpenClawFontFace
    {
        OpenClawFontFace(
            postScriptName: postScriptName,
            resource: resource,
            weights: weights,
            opticalSizes: optical,
            defaultWeight: defaultWeight)
    }
}

/// Faces for app chrome and for the chat transcript. Headings use the same family as body text, as in the
/// Control UI, except in the native pairing.
public struct OpenClawThemeTypography: Hashable, Sendable {
    public var uiBody: OpenClawFontFace
    public var uiDisplay: OpenClawFontFace
    public var chatBody: OpenClawFontFace
    public var chatDisplay: OpenClawFontFace

    public init(
        uiBody: OpenClawFontFace,
        uiDisplay: OpenClawFontFace,
        chatBody: OpenClawFontFace,
        chatDisplay: OpenClawFontFace)
    {
        self.uiBody = uiBody
        self.uiDisplay = uiDisplay
        self.chatBody = chatBody
        self.chatDisplay = chatDisplay
    }

    /// Inter for text and Red Hat Display for headings.
    public static let native = OpenClawThemeTypography(
        uiBody: .inter, uiDisplay: .redHatDisplay, chatBody: .inter, chatDisplay: .redHatDisplay)

    /// The faces for a theme and the person's typeface overrides. A theme without defaults (`nil`) keeps the
    /// native pairing for any role left unset.
    public static func resolve(
        defaults: (ui: OpenClawTypeface, chat: OpenClawTypeface)?,
        ui: OpenClawTypeface?,
        chat: OpenClawTypeface?) -> OpenClawThemeTypography
    {
        var typography = OpenClawThemeTypography.native
        if let face = (ui ?? defaults?.ui)?.face {
            typography.uiBody = face
            typography.uiDisplay = face
        }
        if let face = (chat ?? defaults?.chat)?.face {
            typography.chatBody = face
            typography.chatDisplay = face
        }
        return typography
    }
}

#if os(iOS)
/// Registers bundled theme fonts with the process on first use, so launch only loads the default faces.
enum OpenClawFontRegistry {
    private static let registered = Mutex<Set<String>>([])

    static func register(_ resource: String, bundle: Bundle = .main) {
        let isNew = self.registered.withLock { $0.insert(resource).inserted }
        guard isNew, let url = bundle.url(forResource: resource, withExtension: "ttf") else { return }
        CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
    }
}
#endif
