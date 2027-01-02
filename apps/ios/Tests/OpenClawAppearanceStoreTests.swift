import Observation
import OpenClawKit
import Synchronization
import Testing
import UIKit

struct OpenClawAppearanceStoreTests {
    @Test func `a theme change notifies readers and swaps every color`() throws {
        let store = OpenClawAppearanceStore()
        let before = store.colors.canvas
        let notified = Mutex(false)
        withObservationTracking {
            _ = store.colors.canvas
        } onChange: {
            notified.withLock { $0 = true }
        }
        let tide = try #require(OpenClawThemePalette.builtins["tide"])
        #expect(store.apply(OpenClawAppearance(palette: tide, typography: .native)))
        #expect(notified.withLock { $0 })
        #expect(store.colors.canvas !== before)
        for (style, colors) in [(UIUserInterfaceStyle.light, tide.light), (.dark, tide.dark)] {
            let traits = UITraitCollection(userInterfaceStyle: style)
            #expect(Self.hex(store.colors.canvas, traits) == colors.canvas)
            #expect(Self.hex(store.colors.accent, traits) == colors.accent)
            #expect(Self.hex(store.colors.text, traits) == colors.text)
        }
    }

    @Test func `applying the same appearance changes nothing`() {
        let store = OpenClawAppearanceStore()
        let before = store.colors.canvas
        #expect(!store.apply(.native))
        #expect(store.colors.canvas === before)
    }

    @Test func `filled accent ink falls back to black or white below its contrast`() throws {
        let absolutely = try #require(OpenClawThemePalette.builtins["absolutely"])
        #expect(absolutely.dark.accentFillInk(contrast: 4.5) == 0x000000)
        #expect(absolutely.dark.accentFillInk(contrast: 3) == 0xFFFFFF)
        #expect(absolutely.light.accentFillInk(contrast: 4.5) == absolutely.light.accentFillForeground)
    }

    private static func hex(_ color: UIColor, _ traits: UITraitCollection) -> UInt32 {
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        color.resolvedColor(with: traits).getRed(&red, green: &green, blue: &blue, alpha: &alpha)
        func channel(_ value: CGFloat) -> UInt32 {
            UInt32((value * 255).rounded())
        }
        return channel(red) << 16 | channel(green) << 8 | channel(blue)
    }
}
