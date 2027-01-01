import OpenClawKit
import SwiftUI
import Testing
import UIKit
@testable import OpenClaw
@testable import OpenClawChatUI

struct SwiftUIRenderSmokeTests {
    @MainActor private static func host(_ view: some View, size: CGSize? = nil) -> UIWindow {
        let frame = CGRect(origin: .zero, size: size ?? UIScreen.main.bounds.size)
        let window = UIWindow(frame: frame)
        window.rootViewController = UIHostingController(rootView: view)
        window.makeKeyAndVisible()
        window.rootViewController?.view.setNeedsLayout()
        window.rootViewController?.view.layoutIfNeeded()
        return window
    }

    @Test @MainActor func `Talk microphone states render on compact screens with large text`() {
        var windows: [UIWindow] = []
        defer { windows.forEach { $0.isHidden = true } }
        for muted in [false, true] {
            for typeSize in [DynamicTypeSize.large, .accessibility2] {
                let control = OpenClawChatTalkControl(
                    isEnabled: true,
                    isListening: false,
                    isSpeaking: true,
                    isGatewayConnected: true,
                    statusText: "Speaking",
                    providerLabel: "",
                    isMicrophoneMuted: muted,
                    toggleMicrophone: {},
                    recentTranscript: ["A synthetic reply is still playing."],
                    toggle: { _ in })
                let root = ChatTalkActivityStrip(control: control)
                    .environment(\.dynamicTypeSize, typeSize)
                windows.append(Self.host(root, size: CGSize(width: 320, height: 240)))
            }
        }
    }

    @Test @MainActor func `settings hub fallback builds in light and dark mode`() {
        var windows: [UIWindow] = []
        defer { windows.forEach { $0.isHidden = true } }

        for scheme in [ColorScheme.light, ColorScheme.dark] {
            let appModel = NodeAppModel()
            let gatewayController = GatewayConnectionController(appModel: appModel, startDiscovery: false)

            let root = SettingsHubScreen(navigationPath: .constant([]))
                .environment(AppAppearanceModel())
                .environment(appModel)
                .environment(appModel.voiceWake)
                .environment(gatewayController)
                .preferredColorScheme(scheme)

            windows.append(Self.host(root))
        }
    }

    @Test @MainActor func `Dashboard page without a Dashboard builds the Connection screen`() {
        var windows: [UIWindow] = []
        defer { windows.forEach { $0.isHidden = true } }

        for scheme in [ColorScheme.light, ColorScheme.dark] {
            let appModel = NodeAppModel()
            let gatewayController = GatewayConnectionController(appModel: appModel, startDiscovery: false)

            let root = DashboardPageScreen(path: "/workboard", title: "Workboard")
                .environment(AppAppearanceModel())
                .environment(appModel)
                .environment(appModel.voiceWake)
                .environment(gatewayController)
                .preferredColorScheme(scheme)

            windows.append(Self.host(root))
        }
    }

    @Test @MainActor func `local device settings build across device widths and text sizes`() {
        var windows: [UIWindow] = []
        defer { windows.forEach { $0.isHidden = true } }
        for width in [320.0, 768.0] {
            for typeSize in [DynamicTypeSize.large, .accessibility2] {
                let appModel = NodeAppModel(audioAdmissionInitiallyAllowed: false)
                let controller = GatewayConnectionController(appModel: appModel, startDiscovery: false)
                let root = NavigationStack {
                    SettingsProTab(directRoute: .deviceSettings)
                }
                .environment(AppAppearanceModel())
                .environment(appModel)
                .environment(controller)
                .environment(\.dynamicTypeSize, typeSize)
                windows.append(Self.host(root, size: CGSize(width: width, height: 1024)))
            }
        }
    }

    @Test @MainActor func `settings About destination builds in light and dark mode`() {
        for scheme in [ColorScheme.light, ColorScheme.dark] {
            for typeSize in [DynamicTypeSize.large, .accessibility2] {
                let appModel = NodeAppModel()
                let gatewayController = GatewayConnectionController(appModel: appModel, startDiscovery: false)

                let root = NavigationStack {
                    SettingsProTab(directRoute: .about)
                }
                .environment(AppAppearanceModel())
                .environment(appModel)
                .environment(appModel.voiceWake)
                .environment(gatewayController)
                .environment(\.dynamicTypeSize, typeSize)
                .preferredColorScheme(scheme)

                _ = Self.host(root, size: CGSize(width: 320, height: 852))
            }
        }
    }

    @Test @MainActor func `settings Licenses destination builds in light and dark mode`() throws {
        let document = try #require(LicenseDocumentLoader.bundledDocuments().first)
        var windows: [UIWindow] = []
        defer { windows.forEach { $0.isHidden = true } }

        for scheme in [ColorScheme.light, ColorScheme.dark] {
            let appModel = NodeAppModel()
            let gatewayController = GatewayConnectionController(appModel: appModel, startDiscovery: false)

            let root = NavigationStack {
                SettingsProTab(directRoute: .licenses)
            }
            .environment(AppAppearanceModel())
            .environment(appModel)
            .environment(appModel.voiceWake)
            .environment(gatewayController)
            .preferredColorScheme(scheme)

            windows.append(Self.host(root, size: CGSize(width: 393, height: 852)))
            let detail = NavigationStack { LicenseDocumentDetailView(document: document) }
                .preferredColorScheme(scheme)
            windows.append(Self.host(detail, size: CGSize(width: 393, height: 852)))
        }
    }

    @Test @MainActor func `display math builds valid and fallback view hierarchies`() {
        for typeSize in [DynamicTypeSize.large, .accessibility2] {
            let root = VStack {
                ChatMarkdownRenderer(
                    text: #"Inline math \(E = mc^2\) stays inside prose."#,
                    context: .assistant,
                    variant: .standard,
                    textColor: OpenClawChatTheme.assistantText)
                ChatMathBlockView(block: ChatMathBlock(
                    latex: #"\frac{-b \pm \sqrt{b^2 - 4ac}}{2a}"#,
                    isComplete: true), textColor: OpenClawChatTheme.assistantText)
                ChatMathBlockView(block: ChatMathBlock(
                    latex: #"\notARealCommand{"#,
                    isComplete: true), textColor: OpenClawChatTheme.assistantText)
                ChatMathBlockView(block: ChatMathBlock(
                    latex: "α + β = γ",
                    isComplete: true), textColor: OpenClawChatTheme.assistantText)
                ChatMathBlockView(block: ChatMathBlock(
                    latex: String(repeating: "{", count: 65) + "x",
                    isComplete: true), textColor: OpenClawChatTheme.assistantText)
                ChatMathBlockView(block: ChatMathBlock(
                    latex: String(repeating: #"\bar"#, count: 129) + "x",
                    isComplete: true), textColor: OpenClawChatTheme.assistantText)
                ChatMathBlockView(block: ChatMathBlock(
                    latex: #"x\textcolor{#fff}{}"#,
                    isComplete: true), textColor: OpenClawChatTheme.assistantText)
            }
            .environment(\.dynamicTypeSize, typeSize)

            _ = Self.host(root, size: CGSize(width: 393, height: 240))
        }
    }

    @Test @MainActor func `sidebar approval keeps its own line and caps only its badge width`() {
        func height(needsApproval: Bool, size: DynamicTypeSize, width: CGFloat) -> CGFloat {
            let title = Text(verbatim: "Review the revised onboarding checklist before the release")
                .font(OpenClawType.subheadMedium)
                .lineLimit(1)
                .modifier(RootSidebarApprovalLabel(isVisible: needsApproval))
                .environment(\.dynamicTypeSize, size)
            return UIHostingController(rootView: title).sizeThatFits(in: CGSize(width: width, height: 400)).height
        }
        for size in [DynamicTypeSize.accessibility1, .accessibility5] {
            let wideHeight = height(needsApproval: true, size: size, width: 380)
            #expect(wideHeight > height(needsApproval: false, size: size, width: 380))
            #expect(height(needsApproval: true, size: size, width: 244) == wideHeight)
        }
        // A short title lets the full badge determine the ideal width of the stacked row.
        func badgeWidth(at size: DynamicTypeSize) -> CGFloat {
            let row = Text(verbatim: "A")
                .modifier(RootSidebarApprovalLabel(isVisible: true))
                .fixedSize()
                .environment(\.dynamicTypeSize, size)
            return UIHostingController(rootView: row).sizeThatFits(in: CGSize(width: 380, height: 400)).width
        }
        let maximumWidth = badgeWidth(at: .accessibility2)
        #expect(maximumWidth > badgeWidth(at: .accessibility1))
        #expect(maximumWidth <= 244)
        #expect(badgeWidth(at: .accessibility3) == maximumWidth)
        #expect(badgeWidth(at: .accessibility5) == maximumWidth)
    }

    @Test @MainActor func `transcript skeleton sits on the default rows and grows with dynamic type`() {
        func height(_ typeSize: DynamicTypeSize) -> CGFloat {
            let controller = UIHostingController(
                rootView: ChatTranscriptSkeleton().environment(\.dynamicTypeSize, typeSize))
            return controller.sizeThatFits(in: CGSize(width: 370, height: CGFloat.greatestFiniteMagnitude)).height
        }
        // Bubble, three agent lines, bubble, two lines: the List rows at Large, 18 pt between authors.
        #expect(abs(height(.large) - 254.7) < 0.5)
        #expect(height(.accessibility2) > height(.large) + 100)
    }

    @Test @MainActor func `long user prompt disclosure builds across dynamic type sizes`() {
        let text = Array(repeating: "A long user-authored prompt line.", count: 13).joined(separator: "\n")
        let message = OpenClawChatMessage(
            role: "user",
            content: [OpenClawChatMessageContent(
                type: "text",
                text: text,
                mimeType: nil,
                fileName: nil,
                content: nil)],
            timestamp: nil)

        for typeSize in [DynamicTypeSize.large, .accessibility2] {
            let root = ChatMessageBubble(
                message: message,
                style: .standard,
                markdownVariant: .standard,
                displayOptions: [],
                showsAssistantAvatar: true,
                contextWindowTokens: nil,
                userMessageExpanded: false,
                onToggleUserMessageExpanded: {},
                inlineWidgetScope: ChatInlineWidgetScope(
                    modelID: ObjectIdentifier(Self.self),
                    sessionTarget: OpenClawChatSessionTarget(sessionKey: "main", agentID: nil),
                    sessionGeneration: 0),
                mediaPlaybackAllowed: { true })
                .environment(\.dynamicTypeSize, typeSize)

            _ = Self.host(root, size: CGSize(width: 320, height: 420))
        }
    }

    @Test(.timeLimit(.minutes(1)), arguments: [
        (OpenClawChatMediaKind.image, nil, nil),
        (.audio, nil, .transcode),
        (.video, nil, .transcode),
        (.audio, .native, .native),
        (.video, .native, .native),
        (.audio, .transcode, .transcode),
        (.video, .transcode, .transcode),
    ] as [(OpenClawChatMediaKind, OpenClawChatPlaybackMode?, OpenClawChatPlaybackMode?)])
    @MainActor func `managed previews use their playback route and audio waits for a tap`(
        input: (OpenClawChatMediaKind, OpenClawChatPlaybackMode?, OpenClawChatPlaybackMode?)) async
    {
        let (kind, playback, expectedPlayback) = input
        let prefix = kind == .image ? "artifact_managed_image_" : "artifact_managed_media_"
        let artifactId = prefix + "11111111-1111-4111-8111-111111111111"
        let mimeType = switch kind {
        case .audio: "audio/x-ms-wma"
        case .video: "video/x-matroska"
        default: "image/png"
        }
        let message = OpenClawChatMessage(
            role: "assistant",
            content: [OpenClawChatMessageContent(
                type: kind.rawValue,
                text: nil,
                mimeType: mimeType,
                fileName: nil,
                artifactId: artifactId,
                url: "/api/chat/media/outgoing/main/11111111-1111-4111-8111-111111111111/full",
                alt: "Managed preview",
                width: kind == .video ? 640 : nil,
                height: kind == .video ? 360 : nil,
                playback: playback,
                content: nil)],
            timestamp: 1)
        let requests = AsyncStream<OpenClawChatPlaybackMode?>.makeStream()
        defer { requests.continuation.finish() }
        let root = ChatMessageBubble(
            message: message,
            style: .standard,
            markdownVariant: .standard,
            displayOptions: [],
            showsAssistantAvatar: true,
            contextWindowTokens: nil,
            userMessageExpanded: false,
            onToggleUserMessageExpanded: {},
            inlineWidgetScope: ChatInlineWidgetScope(
                modelID: ObjectIdentifier(Self.self),
                sessionTarget: OpenClawChatSessionTarget(sessionKey: "main", agentID: nil),
                sessionGeneration: 0),
            mediaPlaybackAllowed: { true })
            .environment(\.openClawChatGateway, ChatGatewayResources(
                owner: ObjectIdentifier(Self.self),
                isResolverReady: { true },
                faviconContext: { nil },
                loadFavicon: { _ in nil },
                resolveWidgetResource: { _, _ in nil },
                loadMedia: { requested, requestedKind, playback in
                    #expect(requested == artifactId)
                    #expect(requestedKind == kind)
                    requests.continuation.yield(playback)
                    guard kind == .image else { return nil }
                    return OpenClawChatLoadedMedia.data(OpenClawChatMediaData(
                        data: Data(base64Encoded:
                            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8A" +
                                "AusB9Y9Zl1sAAAAASUVORK5CYII=")!,
                        mimeType: "image/png"))
                }))
        let window = Self.host(root, size: CGSize(width: 393, height: 420))
        defer { window.isHidden = true }

        var iterator = requests.stream.makeAsyncIterator()
        if kind == .audio {
            // An idle audio row must not download merely because it appeared in the transcript.
            try? await Task.sleep(for: .milliseconds(150))
            requests.continuation.finish()
            let requestedPlayback = await iterator.next()
            #expect(requestedPlayback == nil)
        } else {
            let requestedPlayback = await iterator.next()
            #expect(requestedPlayback == .some(expectedPlayback))
        }
    }

    @Test @MainActor func `streaming assistant bubble builds mixed prose and code`() {
        let text = """
        Earlier prose stays visible.

        ```swift
        let answer = 42
        ```

        Trailing streamed words fade in.
        """

        let root = ChatStreamingAssistantBubble(
            text: ChatStreamingAssistantText(sourceText: text, includesThinking: false),
            markdownVariant: .standard,
            showsAssistantAvatar: true)
            .environment(\.openClawAssistantIdentity, ChatAssistantIdentity(name: "OpenClaw", avatarText: "OC"))

        _ = Self.host(root, size: CGSize(width: 393, height: 400))
    }

    @Test @MainActor func `assistant usage footer builds across dynamic type sizes`() throws {
        let usage = try JSONDecoder().decode(
            OpenClawChatUsage.self,
            from: Data(#"{"input":12000,"output":300,"cacheRead":438400,"cacheWrite":307000,"cost":{"total":0.0123}}"#
                .utf8))
        let message = OpenClawChatMessage(
            role: "assistant",
            content: [OpenClawChatMessageContent(
                type: "text",
                text: "A completed assistant response with per-run usage.",
                thinking: nil,
                thinkingSignature: nil,
                mimeType: nil,
                fileName: nil,
                content: nil,
                id: nil,
                name: nil,
                arguments: nil)],
            timestamp: nil,
            usage: usage)

        for typeSize in [DynamicTypeSize.large, .accessibility2] {
            let root = ChatMessageBubble(
                message: message,
                style: .standard,
                markdownVariant: .standard,
                displayOptions: [],
                showsAssistantAvatar: true,
                contextWindowTokens: 1_000_000,
                userMessageExpanded: false,
                onToggleUserMessageExpanded: {},
                inlineWidgetScope: ChatInlineWidgetScope(
                    modelID: ObjectIdentifier(Self.self),
                    sessionTarget: OpenClawChatSessionTarget(sessionKey: "main", agentID: nil),
                    sessionGeneration: 0),
                mediaPlaybackAllowed: { true })
                .environment(\.dynamicTypeSize, typeSize)

            _ = Self.host(root, size: CGSize(width: 320, height: 280))
        }
    }

    @Test @MainActor func `gateway trust prompt alert presents when prompt appears after initial render`() async {
        let appModel = NodeAppModel()
        let gatewayController = Self.gatewayControllerWithCapturedTLSFingerprint(appModel: appModel)
        let root = Color.clear
            .gatewayTrustPromptAlert()
            .environment(gatewayController)

        let window = Self.host(root)
        await Self.triggerGatewayTrustPrompt(controller: gatewayController)
        await Self.waitForPresentedAlert(in: window)

        #expect(window.rootViewController?.presentedViewController is UIAlertController)
    }

    @Test @MainActor func `root prompt alert stack presents gateway trust prompt`() async {
        let appModel = NodeAppModel()
        let gatewayController = Self.gatewayControllerWithCapturedTLSFingerprint(appModel: appModel)
        let root = Color.clear
            .gatewayTrustPromptAlert()
            .deepLinkAgentPromptAlert()
            .environment(appModel)
            .environment(gatewayController)

        let window = Self.host(root)
        await Self.triggerGatewayTrustPrompt(controller: gatewayController)
        await Self.waitForPresentedAlert(in: window)

        #expect(window.rootViewController?.presentedViewController is UIAlertController)
    }

    @Test @MainActor func `root prompt alert stack still presents deep link prompt`() async throws {
        let appModel = NodeAppModel()
        appModel.apply(.connected(GatewaySessionInfo()), to: .node, route: nil)
        let gatewayController = Self.gatewayControllerWithCapturedTLSFingerprint(appModel: appModel)
        let root = Color.clear
            .gatewayTrustPromptAlert()
            .deepLinkAgentPromptAlert()
            .environment(appModel)
            .environment(gatewayController)

        let window = Self.host(root)
        let url = try #require(URL(string: "openclaw://agent?message=hello%20from%20deep%20link"))
        await appModel.handleDeepLink(url: url)
        await Self.waitForPresentedAlert(in: window)

        #expect(window.rootViewController?.presentedViewController is UIAlertController)
    }

    @MainActor private static func gatewayControllerWithCapturedTLSFingerprint(
        appModel: NodeAppModel)
        -> GatewayConnectionController
    {
        GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .reachable },
            tlsFingerprintProbe: { _ in .fingerprint("abc123") })
    }

    @MainActor private static func triggerGatewayTrustPrompt(controller: GatewayConnectionController) async {
        let host = "gateway-\(UUID().uuidString).example.com"
        let port = 18789
        let stableID = "manual|\(host.lowercased())|\(port)"
        defer { GatewayTLSStore.clearFingerprint(stableID: stableID) }
        GatewayTLSStore.clearFingerprint(stableID: stableID)
        await controller.connectManual(host: host, port: port, useTLS: true)
    }

    @MainActor private static func waitForPresentedAlert(in window: UIWindow) async {
        for _ in 0..<10 {
            if window.rootViewController?.presentedViewController != nil { return }
            await Task.yield()
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
    }
}
