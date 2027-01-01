import OpenClawKit
import SwiftUI

#if os(iOS)
import UIKit

public typealias OpenClawChatWallpaperImage = UIImage
#elseif os(macOS)
import AppKit

public typealias OpenClawChatWallpaperImage = NSImage
#endif

/// A private Gateway-profile background resolved by the host for the current
/// connection scope. Hosts pass it through the environment; a nil value keeps
/// the default theme background, including on every failure path.
public struct OpenClawChatWallpaper: Equatable {
    public enum Presentation: Equatable, Sendable {
        /// Artwork fades out toward the composer, like the Dashboard default.
        case faded
        /// Artwork covers the full surface under one uniform scrim.
        case fullBleed
    }

    public let image: OpenClawChatWallpaperImage
    public let presentation: Presentation
    /// Clamped 0–1 preference visibility; drives how strongly the scrim dims
    /// the artwork so transcript text keeps its contrast.
    public let visibility: Double

    public init(
        image: OpenClawChatWallpaperImage,
        presentation: Presentation,
        visibility: Double)
    {
        self.image = image
        self.presentation = presentation
        self.visibility = max(0, min(1, visibility.isFinite ? visibility : 0))
    }

    public static func == (lhs: OpenClawChatWallpaper, rhs: OpenClawChatWallpaper) -> Bool {
        lhs.presentation == rhs.presentation
            && lhs.visibility == rhs.visibility
            && lhs.image.isEqual(rhs.image)
    }
}

extension EnvironmentValues {
    @Entry public var openClawChatWallpaper: OpenClawChatWallpaper?
}

// Host-provided chat background artwork; nil keeps the default surface.
// Default value matches `EnvironmentKey` semantics: no wallpaper set.

/// Wallpaper canvas: theme background, artwork, then a theme scrim so the
/// transcript reads over the image. The web contract governs the artwork:
/// zero visibility suppresses it, and its opacity is the Dashboard's
/// palette-based contrast limit scaled by the saved slider, so every chat
/// text color stays readable over any photograph. Reduce Transparency and
/// increased contrast suppress the artwork, matching the Dashboard behavior.
struct ChatWallpaperBackgroundView: View {
    let wallpaper: OpenClawChatWallpaper

    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.colorScheme) private var colorScheme

    private var suppressesArtwork: Bool {
        self.reduceTransparency || self.colorSchemeContrast == .increased
    }

    #if os(iOS)
    /// Dashboard parity for a custom image: capped by what the chat palette
    /// can keep readable, scaled by visibility, reduced further in light mode.
    private var artworkOpacity: Double {
        ChatWallpaperContrast.artworkOpacity(
            visibility: self.wallpaper.visibility,
            for: self.colorScheme == .dark ? .dark : .light)
    }
    #else
    /// No solid palette to read on this host; the cap alone bounds the art.
    private var artworkOpacity: Double {
        min(ChatWallpaperContrast.imageOpacityCap, self.wallpaper.visibility)
    }
    #endif

    /// 1 - visibility; the person's own visibility choice dims the artwork.
    private var veilOpacity: Double {
        1 - self.wallpaper.visibility
    }

    var body: some View {
        if self.suppressesArtwork || self.wallpaper.visibility <= 0 {
            OpenClawChatTheme.background
        } else {
            GeometryReader { proxy in
                ZStack {
                    OpenClawChatTheme.background
                    self.artwork
                        .opacity(self.artworkOpacity)
                        .frame(width: proxy.size.width, height: proxy.size.height)
                    self.scrim
                        .frame(width: proxy.size.width, height: proxy.size.height)
                }
                .clipped()
            }
        }
    }

    @ViewBuilder
    private var artwork: some View {
        #if os(iOS)
        Image(uiImage: self.wallpaper.image)
            .resizable()
            .scaledToFill()
            .accessibilityHidden(true)
        #elseif os(macOS)
        Image(nsImage: self.wallpaper.image)
            .resizable()
            .scaledToFill()
            .accessibilityHidden(true)
        #endif
    }

    @ViewBuilder
    private var scrim: some View {
        if self.wallpaper.presentation == .fullBleed {
            // Uniform veil with a readability floor even at full visibility.
            OpenClawChatTheme.background.opacity(max(0.25, self.veilOpacity))
        } else {
            self.fadedScrim
        }
    }

    /// Canvas scrim that thickens toward the composer so the writing area
    /// stays readable while the top of the artwork shows through.
    private var fadedScrim: some View {
        LinearGradient(
            gradient: Gradient(stops: [
                .init(color: Self.canvasColor.opacity(0), location: 0),
                .init(
                    color: Self.canvasColor.opacity(min(1, 0.18 + 0.5 * self.veilOpacity)),
                    location: 0.55),
                .init(
                    color: Self.canvasColor.opacity(min(1, max(0.72, 0.5 + 0.5 * self.veilOpacity))),
                    location: 1),
            ]),
            startPoint: .top,
            endPoint: .bottom)
    }

    private static var canvasColor: Color {
        #if os(iOS)
        Color(uiColor: OpenClawIOSBrand.canvas)
        #elseif os(macOS)
        Color(nsColor: .windowBackgroundColor)
        #endif
    }
}
