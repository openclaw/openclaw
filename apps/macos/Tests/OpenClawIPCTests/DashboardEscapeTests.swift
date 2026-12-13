import AppKit
import Testing
@testable import OpenClaw

@MainActor
struct DashboardEscapeTests {
    @Test func `keeping full screen requires both a full screen window and the preference`() throws {
        let escape = try Self.keyEvent()
        #expect(DashboardWebView.shouldKeepFullScreen(for: escape, styleMask: .fullScreen, enabled: true))
        #expect(!DashboardWebView.shouldKeepFullScreen(for: escape, styleMask: .fullScreen, enabled: false))
        #expect(!DashboardWebView.shouldKeepFullScreen(for: escape, styleMask: .titled, enabled: true))
    }

    @Test func `modified Escape and other cancellation keys retain their usual behaviour`() throws {
        for modifier: NSEvent.ModifierFlags in [.command, .control, .option, .shift] {
            let event = try Self.keyEvent(modifiers: modifier)
            #expect(!DashboardWebView.shouldKeepFullScreen(for: event, styleMask: .fullScreen, enabled: true))
        }
        let period = try Self.keyEvent(keyCode: 47, characters: ".")
        #expect(!DashboardWebView.shouldKeepFullScreen(for: period, styleMask: .fullScreen, enabled: true))
    }

    private static func keyEvent(
        keyCode: UInt16 = 53,
        characters: String = "\u{1B}",
        modifiers: NSEvent.ModifierFlags = []) throws -> NSEvent
    {
        try #require(NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: modifiers,
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            characters: characters,
            charactersIgnoringModifiers: characters,
            isARepeat: false,
            keyCode: keyCode))
    }
}
