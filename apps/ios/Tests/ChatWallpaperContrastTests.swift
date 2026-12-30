import Testing
@testable import OpenClawChatUI

struct ChatWallpaperContrastTests {
    // Brand palette (OpenClawIOSBrand) for expectation math.
    private let lightCanvas = (247.0, 246.0, 245.0)
    private let darkCanvas = (27.0, 27.0, 26.0)

    private func rgb(_ red: Double, _ green: Double, _ blue: Double) -> ChatWallpaperContrast.RGB {
        .init(red: red, green: green, blue: blue)
    }

    @Test func `luminance and contrast follow WCAG`() {
        let white = self.rgb(255, 255, 255)
        let black = self.rgb(0, 0, 0)
        #expect(abs(ChatWallpaperContrast.luminance(white) - 1) < 1e-9)
        #expect(abs(ChatWallpaperContrast.luminance(black)) < 1e-9)
        #expect(abs(ChatWallpaperContrast.contrast(white, black) - 21) < 1e-9)
        #expect(abs(ChatWallpaperContrast.contrast(black, white) - 21) < 1e-9)
    }

    @Test func `composite honors the foreground alpha`() {
        let half = ChatWallpaperContrast.RGB(red: 0, green: 0, blue: 0, alpha: 127.5)
        let overWhite = ChatWallpaperContrast.composite(half, over: self.rgb(255, 255, 255))
        for channel in [overWhite.red, overWhite.green, overWhite.blue] {
            #expect(abs(channel - 127.5) < 1e-9)
        }
    }

    @Test func `black text on a white canvas reaches the cap`() {
        let limit = ChatWallpaperContrast.imageOpacityLimit(
            surface: self.rgb(255, 255, 255), foregrounds: [self.rgb(0, 0, 0)])
        #expect(abs(limit - ChatWallpaperContrast.imageOpacityCap) < 0.001)
    }

    @Test func `text already below AA leaves no room for artwork`() {
        // Tertiary label on the light canvas is ~3.2:1 before any artwork.
        let limit = ChatWallpaperContrast.imageOpacityLimit(
            surface: self.rgb(self.lightCanvas.0, self.lightCanvas.1, self.lightCanvas.2),
            foregrounds: [self.rgb(139, 138, 132)])
        #expect(limit < 0.005)
    }

    @Test func `the limit is the largest opacity that preserves contrast`() {
        let surface = self.rgb(self.lightCanvas.0, self.lightCanvas.1, self.lightCanvas.2)
        let foregrounds = [self.rgb(53, 53, 49), self.rgb(94, 94, 88)]
        let limit = ChatWallpaperContrast.imageOpacityLimit(surface: surface, foregrounds: foregrounds)
        // Muted text binds the light palette to roughly a tenth.
        #expect(limit > 0.1)
        #expect(limit < 0.2)
        #expect(ChatWallpaperContrast.preservesContrast(
            opacity: limit, surface: surface, foregrounds: foregrounds, minimumContrast: 4.5))
        #expect(!ChatWallpaperContrast.preservesContrast(
            opacity: limit + 0.01, surface: surface, foregrounds: foregrounds, minimumContrast: 4.5))
    }

    @Test func `a weaker text color never raises the limit`() {
        let surface = self.rgb(self.darkCanvas.0, self.darkCanvas.1, self.darkCanvas.2)
        let strong = ChatWallpaperContrast.imageOpacityLimit(
            surface: surface, foregrounds: [self.rgb(243, 243, 238)])
        let muted = ChatWallpaperContrast.imageOpacityLimit(
            surface: surface, foregrounds: [self.rgb(160, 159, 152)])
        #expect(abs(strong - ChatWallpaperContrast.imageOpacityCap) < 0.001)
        #expect(muted < strong)
    }

    @Test func `no foregrounds means no artwork`() {
        #expect(ChatWallpaperContrast.imageOpacityLimit(surface: self.rgb(255, 255, 255), foregrounds: []) == 0)
    }

    @Test func `brand artwork opacity follows the Dashboard formula`() {
        let light = ChatWallpaperContrast.artworkOpacity(visibility: 1, for: .light)
        let dark = ChatWallpaperContrast.artworkOpacity(visibility: 1, for: .dark)
        // Light mode carries the extra 0.65 reduction, so it is the fainter of the two.
        #expect(light < dark)
        // Visibility scales the limit linearly.
        #expect(abs(ChatWallpaperContrast.artworkOpacity(visibility: 0.5, for: .dark) - dark * 0.5) < 1e-9)
        // Never above the cap, and never fully invisible for a readable palette.
        #expect(dark <= ChatWallpaperContrast.imageOpacityCap)
        #expect(light > 0.05)
    }
}
