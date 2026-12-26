#if os(iOS)
import SwiftUI
import Testing
import UIKit
@testable import OpenClawChatUI

@MainActor
struct ChatComposerPanelControllerTests {
    /// The keyboard rises with the picker's exit, so focus is asked for as it starts to leave, not once it is gone.
    @Test func `closing picker returns focus before sheet is gone`() {
        let (window, editor) = Self.editor()
        defer { window.isHidden = true }
        let panels = ChatComposerPanelController()
        panels.editor = editor
        panels.toggle(.model, composerFocused: true)

        panels.dismiss()
        #expect(editor.isFirstResponder)
    }

    @Test func `chat keeps the keyboard's room until the picker is gone`() {
        let panels = ChatComposerPanelController()
        panels.keyboardInset = 294
        panels.toggle(.model, composerFocused: true)
        panels.keyboardInset = 0
        #expect(panels.heldKeyboardInset == 294)

        panels.dismiss()
        #expect(panels.heldKeyboardInset == 294)
        #expect(panels.keepsComposerOpen)
        panels.pickerDidDismiss()
        #expect(panels.heldKeyboardInset == nil)
        #expect(!panels.keepsComposerOpen)
    }

    @Test func `closing picker opened without keyboard leaves focus alone`() {
        let (window, editor) = Self.editor()
        defer { window.isHidden = true }
        let panels = ChatComposerPanelController()
        panels.editor = editor
        panels.toggle(.model, composerFocused: false)
        panels.dismiss()
        panels.pickerDidDismiss()
        #expect(!editor.isFirstResponder)
    }

    /// A tap outside dismisses the sheet through UIKit; the reporter has to speak before the sheet is gone.
    /// A swipe that springs back (an interactive dismissal cancelled) needs a real drag and is not covered here.
    @Test func `sheet reporter fires as its sheet starts to leave`() async {
        let (window, root) = Self.window()
        defer { window.isHidden = true }
        var events: [String] = []
        let sheet = UIHostingController(rootView: Color.clear.background(
            SheetDismissalReporter(willLeave: { events.append("leaving") }, isGone: { events.append("gone") })))
        sheet.modalPresentationStyle = .pageSheet
        await Self.present(sheet, from: root)

        await withCheckedContinuation { done in
            root.dismiss(animated: true) {
                events.append("dismissed")
                done.resume()
            }
        }
        #expect(events.first == "leaving")
        #expect(events.contains("gone"))
        #expect(events.count == 3)
    }

    @Test func `sheet reporter ignores pages pushed inside the sheet`() async {
        let (window, root) = Self.window()
        defer { window.isHidden = true }
        var leaves = 0
        let page = UIHostingController(rootView: Color.clear.background(
            SheetDismissalReporter(willLeave: { leaves += 1 }, isGone: { leaves += 1 })))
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

    private static func editor() -> (UIWindow, UITextView) {
        let (window, root) = Self.window()
        let editor = UITextView()
        root.view.addSubview(editor)
        return (window, editor)
    }

    private static func present(_ sheet: UIViewController, from root: UIViewController) async {
        await withCheckedContinuation { done in root.present(sheet, animated: false) { done.resume() } }
        sheet.view.layoutIfNeeded()
    }
}
#endif
