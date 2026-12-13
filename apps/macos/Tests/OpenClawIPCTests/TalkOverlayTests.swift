import AppKit
import SwiftUI
import Testing
@testable import OpenClaw

@MainActor
private final class ToggleCounter {
    var count = 0
}

@Suite(.serialized)
@MainActor
struct TalkOverlayTests {
    @Test
    func `visibility intent changes before animations complete`() throws {
        _ = NSApplication.shared
        let controller = TalkOverlayController()
        controller.present()
        let window = try #require(NSApplication.shared.windows.first {
            ($0.contentView as? NSHostingView<TalkOverlayView>)?.rootView.controller === controller
        })
        defer { window.orderOut(nil) }

        #expect(controller.model.isVisible)
        controller.dismiss()
        #expect(!controller.model.isVisible)
        controller.present()
        #expect(controller.model.isVisible)
        controller.dismiss()
        #expect(!controller.model.isVisible)
    }

    @Test
    func `clicking the orb toggles pause`() throws {
        _ = NSApplication.shared
        let toggles = ToggleCounter()
        let controller = TalkOverlayController(actions: {
            TalkOverlayController.Actions(
                togglePaused: { toggles.count += 1 },
                stopSpeaking: {},
                pauseForDrag: {},
                exit: {})
        })
        controller.present()
        let window = try #require(NSApplication.shared.windows.first {
            ($0.contentView as? NSHostingView<TalkOverlayView>)?.rootView.controller === controller
        })
        defer { window.orderOut(nil) }
        window.contentView?.layoutSubtreeIfNeeded()

        let inset = TalkOverlayController.orbPadding + TalkOverlayController.orbSize / 2
        let orbCenter = NSPoint(
            x: TalkOverlayController.overlaySize - inset,
            y: TalkOverlayController.overlaySize - inset)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let event = try #require(NSEvent.mouseEvent(
                with: type,
                location: orbCenter,
                modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber,
                context: nil,
                eventNumber: 0,
                clickCount: 1,
                pressure: 1))
            window.sendEvent(event)
        }

        #expect(toggles.count == 1)
    }
}
