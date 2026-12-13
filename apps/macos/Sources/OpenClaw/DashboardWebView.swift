import AppKit
import WebKit

final class DashboardWebView: WKWebView {
    private static let hiddenContextMenuIdentifiers: Set<String> = [
        "WKMenuItemIdentifierReload",
        "WKMenuItemIdentifierOpenLinkInNewWindow",
        "WKMenuItemIdentifierOpenImageInNewWindow",
        "WKMenuItemIdentifierOpenMediaInNewWindow",
        "WKMenuItemIdentifierOpenFrameInNewWindow",
        "WKMenuItemIdentifierDownloadLinkedFile",
        "WKMenuItemIdentifierDownloadImage",
        "WKMenuItemIdentifierDownloadMedia",
    ]

    // swiftlint:disable:next prohibited_super_call
    override func doCommand(by selector: Selector) {
        if selector == #selector(NSResponder.cancelOperation(_:)),
           let window = self.window, window.attachedSheet == nil,
           let event = NSApp.currentEvent, event.window === window,
           Self.shouldKeepFullScreen(
               for: event,
               styleMask: window.styleMask,
               enabled: AppDefaults.standard.bool(forKey: keepFullScreenOnEscapeKey))
        {
            return
        }
        super.doCommand(by: selector)
    }

    static func shouldKeepFullScreen(for event: NSEvent, styleMask: NSWindow.StyleMask, enabled: Bool) -> Bool {
        enabled && styleMask.contains(.fullScreen) && event.type == .keyDown && event.keyCode == 53 &&
            event.modifierFlags.isDisjoint(with: [.command, .control, .option, .shift])
    }

    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        let items = Self.filteredContextMenuItems(menu.items)
        menu.removeAllItems()
        for item in items {
            menu.addItem(item)
        }
    }

    static func filteredContextMenuItems(_ items: [NSMenuItem]) -> [NSMenuItem] {
        var filtered: [NSMenuItem] = []
        for item in items where !Self.hiddenContextMenuIdentifiers.contains(item.identifier?.rawValue ?? "") {
            if item.isSeparatorItem, filtered.last?.isSeparatorItem != false {
                continue
            }
            filtered.append(item)
        }
        if filtered.last?.isSeparatorItem == true {
            filtered.removeLast()
        }
        return filtered
    }
}
