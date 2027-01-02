import AppKit
import CoreImage
import UniformTypeIdentifiers
import WebKit

final class DashboardWebView: WKWebView {
    var pasteboard = NSPasteboard.general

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

    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        let items = Self.filteredContextMenuItems(menu.items)
        menu.removeAllItems()
        for item in items {
            // WebKit's own Paste item doesn't go through `paste:`.
            if item.identifier?.rawValue == "WKMenuItemIdentifierPaste" {
                item.target = self
                item.action = #selector(self.paste(_:))
            }
            menu.addItem(item)
        }
    }

    /// WebKit drops clipboard images that are only HEIC, which is how macOS copies HDR screenshots.
    @objc func paste(_ sender: Any?) {
        if let jpeg = self.heicScreenshotAsJPEG() {
            self.callAsyncJavaScript(
                Self.pasteImageScript,
                arguments: ["jpeg": jpeg.base64EncodedString()],
                in: nil,
                in: .defaultClient)
            return
        }
        // WKWebView implements `paste:` but doesn't declare it, so `super.paste` isn't available.
        let selector = #selector(self.paste(_:))
        guard let method = class_getInstanceMethod(WKWebView.self, selector) else { return }
        typealias Paste = @convention(c) (WKWebView, Selector, Any?) -> Void
        unsafeBitCast(method_getImplementation(method), to: Paste.self)(self, selector, sender)
    }

    private func heicScreenshotAsJPEG() -> Data? {
        let heic = NSPasteboard.PasteboardType(UTType.heic.identifier)
        guard let items = self.pasteboard.pasteboardItems, items.count == 1, items[0].types == [heic],
              let data = items[0].data(forType: heic),
              let image = CIImage(data: data, options: [.toneMapHDRtoSDR: true, .applyOrientationProperty: true]),
              let sRGB = CGColorSpace(name: CGColorSpace.sRGB)
        else { return nil }
        return CIContext().jpegRepresentation(of: image, colorSpace: sRGB)
    }

    private static let pasteImageScript = """
    let target = document.activeElement ?? document.body;
    while (target.shadowRoot?.activeElement) target = target.shadowRoot.activeElement;
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([Uint8Array.fromBase64(jpeg)], "image.jpg", { type: "image/jpeg" }));
    target.dispatchEvent(new ClipboardEvent("paste", {
      clipboardData, bubbles: true, cancelable: true, composed: true,
    }));
    """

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
