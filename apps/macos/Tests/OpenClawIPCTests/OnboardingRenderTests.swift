import AppKit
import OpenClawChatUI
import SwiftUI
import Testing
@testable import OpenClaw

@MainActor
struct OnboardingRenderTests {
    @Test func `welcome mascot stays still and mouthless`() async throws {
        let onboarding = OnboardingView(state: AppState(preview: true))
        let host = NSHostingView(rootView: onboarding.heroIcon)
        let window = NSWindow(
            contentRect: NSRect(x: -4000, y: -4000, width: 130, height: 130),
            styleMask: .borderless,
            backing: .buffered,
            defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.close() }
        window.orderBack(nil)
        host.layoutSubtreeIfNeeded()

        func frame() throws -> Data {
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            func hasFaceInk(at x: Int) -> Bool {
                (bitmap.pixelsHigh / 5..<bitmap.pixelsHigh * 4 / 5).contains { y in
                    guard let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { return false }
                    return color.alphaComponent > 0.9 && color.brightnessComponent < 0.15
                }
            }
            #expect(hasFaceInk(at: bitmap.pixelsWide * 3 / 8))
            #expect(hasFaceInk(at: bitmap.pixelsWide * 5 / 8))
            #expect(!hasFaceInk(at: bitmap.pixelsWide / 2))
            return try #require(bitmap.representation(using: .png, properties: [:]))
        }

        let first = try frame()
        try await Task.sleep(for: .milliseconds(350))
        #expect(try frame() == first)
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["OPENCLAW_ONBOARDING_RENDER_DIR"] != nil))
    func `native onboarding pages render`() throws {
        let output = try Self.outputDirectory()
        let state = AppState(preview: true)
        state.connectionMode = .local
        state.isPaused = true
        let view = OnboardingView(state: state, gatewaySelectionPersister: { true }, dashboardHandoffOpener: { _ in })
        let pages = [(2, "getting-ready"), (3, "connect-ai"), (4, "find"), (5, "reach")]
        for (page, name) in pages {
            try Self.capturePage(
                view.pageView(for: page, contentHeight: OnboardingView.contentHeight(for: OnboardingView.windowHeight)),
                name: name,
                label: "Native page · default window size · navigation omitted · no live connection",
                output: output)
        }
        // The first screen includes navigation: its primary action is the hosting choice.
        let fresh = AppState(preview: true)
        fresh.onboardingSeen = false
        fresh.connectionMode = .unconfigured
        let first = OnboardingView(state: fresh, gatewaySelectionPersister: { true }, dashboardHandoffOpener: { _ in })
        let pageHeight = OnboardingView.contentHeight(for: OnboardingView.windowHeight)
        try Self.capture(
            VStack(spacing: 0) {
                first.heroIcon.offset(y: 10).frame(height: 145)
                first.pageView(for: 0, contentHeight: pageHeight)
                    .frame(width: OnboardingView.windowWidth, height: pageHeight)
                Spacer(minLength: 0)
                first.navigationBar
            }
            .frame(width: OnboardingView.windowWidth, height: OnboardingView.windowHeight),
            name: "first-screen",
            label: "Fresh first run · default window size · page and navigation views · no live connection",
            output: output)
        state.connectionMode = .unconfigured
        try Self.capturePage(
            view.pageView(for: 9, contentHeight: OnboardingView.contentHeight(for: OnboardingView.windowHeight)),
            name: "done-later",
            label: "Native page · Set up later · default window size · navigation omitted",
            output: output)
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["OPENCLAW_ONBOARDING_RENDER_DIR"] != nil))
    func `onboarding guide lines render beside the mascot`() throws {
        let output = try Self.outputDirectory()
        for line in OnboardingGuideLine.allCases {
            try Self.capture(
                OnboardingGuideHero(mood: Self.mood(for: line), accessory: .none, line: line.text),
                name: "guide-\(line)",
                label: "Guide line · \(line) · hero row",
                output: output)
        }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["OPENCLAW_ONBOARDING_RENDER_DIR"] != nil))
    func `long guide lines keep the navigation bar on screen at the minimum window height`() throws {
        let output = try Self.outputDirectory()
        let longest = try #require(OnboardingGuideLine.allCases.max { $0.text.count < $1.text.count })
        let stretched = [longest.text, longest.text, longest.text].joined(separator: " ")
        let state = AppState(preview: true)
        state.connectionMode = .local
        state.isPaused = true
        let view = OnboardingView(state: state, gatewaySelectionPersister: { true }, dashboardHandoffOpener: { _ in })
        let height = OnboardingView.minimumWindowHeight
        for (name, text) in [("guide-window-longest", longest.text), ("guide-window-stretched", stretched)] {
            for dark in [false, true] {
                let frames = FrameBox()
                let content = OnboardingWindowLayout(
                    mood: .curious,
                    accessory: .none,
                    line: text,
                    pages: { contentHeight in
                        view.pageView(for: view.reachabilityPageIndex, contentHeight: contentHeight)
                            .frame(width: OnboardingView.windowWidth, height: contentHeight, alignment: .top)
                            .clipped()
                            .recordFrame("pages", in: frames)
                    },
                    navigation: { view.navigationBar.recordFrame("navigation", in: frames) })
                    .frame(width: OnboardingView.windowWidth, height: height)
                    .coordinateSpace(name: FrameBox.space)
                    .background(Color(nsColor: .windowBackgroundColor))
                    .environment(\.locale, Locale(identifier: "en_US"))
                    .environment(\.colorScheme, dark ? .dark : .light)
                let hosting = NSHostingView(rootView: content)
                hosting.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
                hosting.setFrameSize(NSSize(width: OnboardingView.windowWidth, height: height))
                let window = NSWindow(contentRect: hosting.frame, styleMask: [], backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false
                window.contentView = hosting
                defer {
                    window.contentView = nil
                    window.close()
                }
                hosting.layoutSubtreeIfNeeded()
                let navigation = try #require(frames.values["navigation"], "navigation bar was not laid out")
                let pages = try #require(frames.values["pages"], "page area was not laid out")
                #expect(navigation.maxY <= height + 0.5, "\(name): navigation bar fell off the window")
                #expect(navigation.height >= OnboardingView.navigationBarHeight - 0.5)
                #expect(pages.maxY <= navigation.minY + 0.5, "\(name): pages overlap the navigation bar")
                #expect(pages.minY >= OnboardingGuideHero.minimumHeight - 0.5, "\(name): pages overlap the hero")
                let bitmap = try #require(hosting.bitmapImageRepForCachingDisplay(in: hosting.bounds))
                hosting.cacheDisplay(in: hosting.bounds, to: bitmap)
                let png = try #require(bitmap.representation(using: .png, properties: [:]))
                try png.write(to: output.appendingPathComponent("\(name)-\(dark ? "dark" : "light").png"))
            }
        }
    }

    private static func mood(for line: OnboardingGuideLine) -> OpenClawMascotMood {
        OnboardingGuideLineTests.allSnapshots()
            .first { OnboardingView.guideLine(for: $0) == line }
            .map { OnboardingView.mascotMood(for: $0) } ?? .idle
    }

    static func outputDirectory() throws -> URL {
        let environment = ProcessInfo.processInfo.environment
        let output = try URL(fileURLWithPath: #require(environment["OPENCLAW_ONBOARDING_RENDER_DIR"]))
        let canary = try #require(environment["OPENCLAW_ONBOARDING_DENIED_FILE"])
        try #require((try? Data(contentsOf: URL(fileURLWithPath: canary))) == nil)
        let home = try #require(environment["CFFIXED_USER_HOME"])
        try #require(NSHomeDirectory() == home)
        return output
    }

    static func capturePage(_ content: some View, name: String, label: String, output: URL) throws {
        // Match OnboardingView's default content rectangle and mascot metrics.
        // Leave navigation's space empty rather than fabricate an active route or verified AI state.
        try self.capture(
            VStack(spacing: 0) {
                GlowingOpenClawIcon(size: 130).offset(y: 10).frame(height: 145)
                content.frame(
                    width: OnboardingView.windowWidth,
                    height: OnboardingView.contentHeight(for: OnboardingView.windowHeight))
                Spacer(minLength: 0)
            }
            .frame(width: OnboardingView.windowWidth, height: OnboardingView.windowHeight),
            name: name,
            label: label,
            output: output)
    }

    static func capture(
        _ content: some View,
        name: String,
        label: String,
        output: URL,
        width: CGFloat = OnboardingView.windowWidth,
        dark: Bool? = nil) throws
    {
        for dark in dark.map({ [$0] }) ?? [false, true] {
            let hosting = NSHostingView(rootView: VStack(spacing: 0) {
                content
                Divider()
                Text(label).font(.caption).foregroundStyle(.secondary).padding(10)
            }
            .frame(width: width)
            .fixedSize(horizontal: false, vertical: true)
            .background(Color(nsColor: .windowBackgroundColor))
            .environment(\.locale, Locale(identifier: "en_US"))
            .environment(\.colorScheme, dark ? .dark : .light))
            hosting.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            hosting.setFrameSize(hosting.fittingSize)
            let window = NSWindow(contentRect: hosting.frame, styleMask: [], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = hosting
            defer {
                window.contentView = nil
                window.close()
            }
            hosting.layoutSubtreeIfNeeded()
            let bitmap = try #require(hosting.bitmapImageRepForCachingDisplay(in: hosting.bounds))
            hosting.cacheDisplay(in: hosting.bounds, to: bitmap)
            let png = try #require(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: output.appendingPathComponent("\(name)-\(dark ? "dark" : "light").png"))
        }
    }
}

@MainActor
final class FrameBox {
    static let space = "onboarding-window"
    var values: [String: CGRect] = [:]
}

private struct FramePreferenceKey: PreferenceKey {
    static let defaultValue: [String: CGRect] = [:]
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue()) { _, new in new }
    }
}

extension View {
    @MainActor
    fileprivate func recordFrame(_ name: String, in box: FrameBox) -> some View {
        self
            .background {
                GeometryReader { proxy in
                    Color.clear.preference(
                        key: FramePreferenceKey.self,
                        value: [name: proxy.frame(in: .named(FrameBox.space))])
                }
            }
            .onPreferenceChange(FramePreferenceKey.self) { frames in
                MainActor.assumeIsolated { box.values.merge(frames) { _, new in new } }
            }
    }
}
