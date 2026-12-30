#if os(macOS)
import AppKit
import SwiftMath
import SwiftUI
import Testing
@testable import OpenClawChatUI

@MainActor
struct ChatMathBlockViewTests {
    @Test(arguments: [false, true])
    func `display math retains its typeset bounds in transcript layout`(usesSplitView: Bool) throws {
        _ = NSApplication.shared
        let message = OpenClawChatMessage(
            role: "assistant",
            content: [OpenClawChatMessageContent(
                type: "text",
                text: "Before the equation.\n\n$$E = mc^2$$\n\nAfter the equation.",
                mimeType: nil,
                fileName: nil,
                content: nil)],
            timestamp: nil)
        let content = ScrollView {
            LazyVStack(alignment: .leading) {
                ChatMessageBubble(
                    message: message,
                    style: .standard,
                    markdownVariant: .standard,
                    displayOptions: [],
                    showsAssistantAvatar: usesSplitView,
                    contextWindowTokens: nil,
                    userMessageExpanded: false,
                    onToggleUserMessageExpanded: {},
                    inlineWidgetScope: ChatInlineWidgetScope(
                        modelID: ObjectIdentifier(Self.self),
                        sessionTarget: OpenClawChatSessionTarget(sessionKey: "main", agentID: nil),
                        sessionGeneration: 0),
                    mediaPlaybackAllowed: { false })
                    .environment(\.openClawAssistantIdentity, ChatAssistantIdentity(name: "OpenClaw", avatarText: "OC"))
            }
            .frame(maxWidth: .infinity)
        }
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 960, height: 680),
            styleMask: [.titled, .closable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false)
        let host: NSView
        if usesSplitView {
            // Full chat's split-view host can collapse an equation that sizes
            // correctly in Quick Chat's direct host. Exercise both containers.
            let controller = NSHostingController(rootView: NavigationSplitView {
                Text("Sessions")
                    .navigationSplitViewColumnWidth(min: 200, ideal: 240, max: 340)
            } detail: {
                content
            })
            window.contentViewController = controller
            controller.sceneBridgingOptions = [.toolbars]
            host = controller.view
        } else {
            host = NSHostingView(rootView: content)
            window.contentView = host
        }
        defer {
            window.contentViewController = nil
            window.contentView = nil
        }

        for layoutWidth in [CGFloat(960), CGFloat(620), CGFloat(960)] {
            window.setContentSize(NSSize(width: layoutWidth, height: 400))
            host.layoutSubtreeIfNeeded()
            let label = try #require(Self.mathLabel(in: host))
            #expect(label.error == nil)
            let typesetSize = label.fittingSize
            #expect(typesetSize.width > 0)
            #expect(typesetSize.height > 0)
            #expect(label.bounds.width + 0.5 >= typesetSize.width)
            #expect(label.bounds.height + 0.5 >= typesetSize.height)
        }
    }

    @Test func `display math stays on one line in a slightly narrow frame`() throws {
        _ = NSApplication.shared
        let host = NSHostingView(rootView: ChatMarkdownRenderer(
            text: #"""
            $$
            e \le 0.001 \quad\text{and}\quad p_{99} < 250\,ms
            $$
            """#,
            context: .assistant,
            variant: .standard,
            textColor: .primary))
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 420, height: 200),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false)
        window.contentView = host
        defer { window.contentView = nil }
        host.layoutSubtreeIfNeeded()

        let label = try #require(Self.mathLabel(in: host))
        let typesetSize = Self.unwrappedSize(of: label)
        label.frame.size = CGSize(width: typesetSize.width - 1, height: typesetSize.height)
        label.needsLayout = true
        label.layoutSubtreeIfNeeded()
        let laidOut = try #require(label.displayList)
        #expect(
            laidOut.ascent + laidOut.descent <= typesetSize.height + 0.5,
            "laid out \(laidOut.ascent + laidOut.descent) in \(typesetSize)")
    }

    private static func unwrappedSize(of label: MTMathUILabel) -> CGSize {
        let reference = MTMathUILabel()
        reference.labelMode = label.labelMode
        reference.fontSize = label.fontSize
        reference.latex = label.latex
        return reference.intrinsicContentSize
    }

    private static func mathLabel(in view: NSView) -> MTMathUILabel? {
        if let label = view as? MTMathUILabel { return label }
        return view.subviews.lazy.compactMap { Self.mathLabel(in: $0) }.first
    }
}
#elseif os(iOS)
import SwiftMath
import SwiftUI
import Testing
import UIKit
@testable import OpenClawChatUI

@MainActor
struct ChatMathBlockViewTests {
    @Test func `display math retains its typeset bounds in the transcript bubble`() async throws {
        let message = OpenClawChatMessage(
            role: "assistant",
            content: [OpenClawChatMessageContent(
                type: "text",
                text: #"""
                The gate is:

                $$
                e \le 0.001 \quad\text{and}\quad p_{99} < 250\,ms
                $$

                After the equation.
                """#,
                mimeType: nil,
                fileName: nil,
                content: nil)],
            timestamp: nil)
        let host = UIHostingController(rootView: ScrollView {
            LazyVStack(alignment: .leading) {
                ChatMessageBubble(
                    message: message,
                    style: .standard,
                    markdownVariant: .standard,
                    displayOptions: [],
                    showsAssistantAvatar: false,
                    contextWindowTokens: nil,
                    userMessageExpanded: false,
                    onToggleUserMessageExpanded: {},
                    inlineWidgetScope: ChatInlineWidgetScope(
                        modelID: ObjectIdentifier(Self.self),
                        sessionTarget: OpenClawChatSessionTarget(sessionKey: "main", agentID: nil),
                        sessionGeneration: 0),
                    mediaPlaybackAllowed: { false })
            }
        })
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 800))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        for _ in 0..<500 where Self.mathLabel(in: host.view) == nil {
            try await Task.sleep(for: .milliseconds(10))
            window.layoutIfNeeded()
        }

        let label = try #require(Self.mathLabel(in: host.view))
        let typesetSize = Self.unwrappedSize(of: label)
        #expect(label.error == nil)

        // Layout can hand the label a frame a fraction narrower than the equation. It must not wrap:
        // the frame is one line high, so a second line clips both.
        label.frame.size = CGSize(width: typesetSize.width - 1, height: typesetSize.height)
        label.setNeedsLayout()
        label.layoutIfNeeded()
        let laidOut = try #require(label.displayList)
        #expect(
            laidOut.ascent + laidOut.descent <= typesetSize.height + 0.5,
            "laid out \(laidOut.ascent + laidOut.descent) in \(typesetSize)")
    }

    private static func unwrappedSize(of label: MTMathUILabel) -> CGSize {
        let reference = MTMathUILabel()
        reference.labelMode = label.labelMode
        reference.fontSize = label.fontSize
        reference.latex = label.latex
        return reference.intrinsicContentSize
    }

    private static func mathLabel(in view: UIView) -> MTMathUILabel? {
        if let label = view as? MTMathUILabel { return label }
        return view.subviews.lazy.compactMap { Self.mathLabel(in: $0) }.first
    }
}
#endif
