import QuartzCore
import SwiftUI
import Testing
import UIKit
@testable import OpenClaw

@MainActor
struct RootSidebarShellContinuityTests {
    private final class Recorder {
        var label: UILabel?
        var setDraft: ((String) -> Void)?
        var contentFrame: CGRect?
    }

    private struct ProbeLabel: UIViewRepresentable {
        let identity: UUID
        @Binding var draft: String
        let recorder: Recorder

        func makeUIView(context: Context) -> UILabel {
            UILabel()
        }

        func updateUIView(_ label: UILabel, context: Context) {
            label.text = "\(self.identity.uuidString)|\(self.draft)"
            self.recorder.label = label
            self.recorder.setDraft = { self.draft = $0 }
        }
    }

    private struct StatefulDetail: View {
        @State private var identity = UUID()
        @State private var draft = ""
        let recorder: Recorder

        var body: some View {
            Color.clear
                .overlay(alignment: .topLeading) {
                    ProbeLabel(identity: self.identity, draft: self.$draft, recorder: self.recorder)
                }
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: {
                    self.recorder.contentFrame = $0
                }
        }
    }

    private struct Harness: View {
        let isDrawer: Bool
        let isPresented: Bool
        let reduceMotion: Bool
        var isRightToLeft = false
        let recorder: Recorder

        var body: some View {
            RootSidebarShell(
                sidebarWidth: 316,
                isDrawerLayout: self.isDrawer,
                presentation: RootSidebarPresentation(isPresented: self.isPresented),
                openingRegion: .edge,
                reduceMotion: self.reduceMotion,
                animation: nil,
                onShow: {},
                onHide: {},
                sidebar: Color.clear,
                detail: StatefulDetail(recorder: self.recorder),
                contentSafeAreaInsets: .init())
                .environment(\.layoutDirection, self.isRightToLeft ? .rightToLeft : .leftToRight)
        }
    }

    /// The card paints under the system bars and rounds only its corners, and only beside an open drawer.
    /// Its content keeps the horizontal safe area. It narrows only beside a persistent sidebar, where the card
    /// itself still reaches both screen edges and leaves the sidebar's touches alone.
    @Test(arguments: [
        (true, false, false), (true, true, false), (true, true, true),
        (false, false, false), (false, true, false), (false, true, true),
    ])
    func `the card covers the safe areas and only a persistent sidebar narrows its content`(
        isDrawer: Bool,
        isPresented: Bool,
        isRightToLeft: Bool) throws
    {
        let recorder = Recorder()
        let host = UIHostingController(rootView: Harness(
            isDrawer: isDrawer,
            isPresented: isPresented,
            reduceMotion: false,
            isRightToLeft: isRightToLeft,
            recorder: recorder))
        host.additionalSafeAreaInsets = UIEdgeInsets(top: 50, left: 70, bottom: 30, right: 90)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 500, height: 700))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        RootSidebarShellInvalidationTests.settle(host.view)
        let card = try #require(RootSidebarShellInvalidationTests.descendant(
            RootSidebarCardContainerView.self, of: window))
        let label = try #require(recorder.label)
        let clip = try #require(sequence(first: label as UIView, next: \.superview).first { $0.clipsToBounds })
        let content = try #require(recorder.contentFrame)

        #expect(card.convert(card.bounds, to: window) == window.bounds)
        #expect(clip.bounds.size == window.bounds.size)
        #expect(clip.layer.cornerRadius == (isDrawer && isPresented ? RootSidebarCardMotion.cornerRadius : 0))
        let sidebar: CGFloat = !isDrawer && isPresented ? 316 : 0
        #expect(abs(content.width - (500 - 70 - 90 - sidebar)) < 0.5, "\(content)")
        if !isPresented || !isDrawer {
            #expect(abs(content.minX - (isRightToLeft ? 70 : 70 + sidebar)) < 0.5, "\(content)")
        }
        if sidebar > 0 {
            let edge = isRightToLeft ? 500 - 90 - sidebar : 70 + sidebar
            #expect(card.hitTest(CGPoint(x: isRightToLeft ? edge + 5 : edge - 5, y: 300), with: nil) == nil)
            #expect(card.hitTest(CGPoint(x: isRightToLeft ? edge - 5 : edge + 5, y: 300), with: nil) != nil)
        }
    }

    @Test(arguments: [false, true])
    func `detail local state and native view survive layout and visibility transitions`(reduceMotion: Bool) throws {
        let recorder = Recorder()
        let host = UIHostingController(rootView: Harness(
            isDrawer: true, isPresented: false, reduceMotion: reduceMotion, recorder: recorder))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 744, height: 1133))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        RootSidebarShellInvalidationTests.settle(host.view)
        let originalLabel = try #require(recorder.label)
        let setDraft = try #require(recorder.setDraft)
        setDraft("Unsent draft survives resizing")
        RootSidebarShellInvalidationTests.settle(host.view)
        let originalText = try #require(originalLabel.text)
        #expect(originalText.hasSuffix("|Unsent draft survives resizing"))

        for (isDrawer, isPresented, width): (Bool, Bool, CGFloat) in [
            (true, true, 744),
            (false, true, 1133),
            (false, false, 1133),
            (false, true, 1133),
            (true, false, 744),
        ] {
            window.frame.size.width = width
            host.rootView = Harness(
                isDrawer: isDrawer, isPresented: isPresented, reduceMotion: reduceMotion, recorder: recorder)
            RootSidebarShellInvalidationTests.settle(host.view)
            #expect(recorder.label === originalLabel)
            #expect(recorder.label?.text == originalText)
        }
    }
}
