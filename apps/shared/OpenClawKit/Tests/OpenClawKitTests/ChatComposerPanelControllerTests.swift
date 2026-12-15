#if os(iOS)
import SwiftUI
import Testing
import UIKit
@testable import OpenClawChatUI

@MainActor
struct ChatComposerPanelControllerTests {
    /// The keyboard rises with the picker's exit, so focus is asked for as it starts to leave, not once it is gone.
    @Test func `closing picker returns focus before sheet is gone`() {
        let panels = ChatComposerPanelController()
        panels.toggle(.model, composerFocused: true)

        panels.dismiss()
        #expect(panels.focusRequest == 1)

        panels.pickerDidDismiss()
        #expect(panels.focusRequest == 1)
    }

    @Test func `closing picker opened without keyboard leaves focus alone`() {
        let panels = ChatComposerPanelController()
        panels.toggle(.model, composerFocused: false)
        panels.dismiss()
        panels.pickerDidDismiss()
        #expect(panels.focusRequest == 0)
    }

    /// A tap outside dismisses the sheet through UIKit; the reporter has to speak before the sheet is gone.
    /// A swipe that springs back (an interactive dismissal cancelled) needs a real drag and is not covered here.
    @Test func `sheet reporter fires as its sheet starts to leave`() async {
        let (window, root) = Self.window()
        defer { window.isHidden = true }
        var events: [String] = []
        let sheet = UIHostingController(rootView: Color.clear.background(
            SheetWillDismissReporter { events.append("leaving") }))
        sheet.modalPresentationStyle = .pageSheet
        await Self.present(sheet, from: root)

        await withCheckedContinuation { done in
            root.dismiss(animated: true) {
                events.append("gone")
                done.resume()
            }
        }
        #expect(events == ["leaving", "gone"])
    }

    @Test func `sheet reporter ignores pages pushed inside the sheet`() async {
        let (window, root) = Self.window()
        defer { window.isHidden = true }
        var leaves = 0
        let page = UIHostingController(rootView: Color.clear.background(SheetWillDismissReporter { leaves += 1 }))
        let sheet = UINavigationController(rootViewController: page)
        await Self.present(sheet, from: root)

        sheet.pushViewController(UIViewController(), animated: false)
        sheet.view.layoutIfNeeded()
        #expect(leaves == 0)
        await withCheckedContinuation { done in root.dismiss(animated: false) { done.resume() } }
    }

    private static func window() -> (UIWindow, UIViewController) {
        let window = UIWindow(frame: UIScreen.main.bounds)
        let root = UIViewController()
        window.rootViewController = root
        window.makeKeyAndVisible()
        return (window, root)
    }

    private static func present(_ sheet: UIViewController, from root: UIViewController) async {
        await withCheckedContinuation { done in root.present(sheet, animated: false) { done.resume() } }
        sheet.view.layoutIfNeeded()
    }
}
#endif
