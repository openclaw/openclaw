#if os(iOS)
import OpenClawKit
import SwiftUI
import WebKit

struct ChatYouTubeCard: View {
    @Environment(ChatYouTubePlayback.self) private var playback
    @State private var cardID = UUID()
    @Environment(\.openURL) private var openURL
    @Environment(\.openClawChatGateway) private var gateway
    @Environment(\.openClawEmbeddedBrowserUnavailableReason) private var browserUnavailableReason
    let video: ChatYouTubeVideo
    let title: String?
    let sandbox: String?
    let playbackAllowed: @MainActor @Sendable () -> Bool
    @State private var cover: UIImage?
    @State private var permitted = false
    @State private var stageWidth: CGFloat = 0
    @State private var stageVisible = false
    @State private var pendingTap: Task<Void, Never>?

    private var name: String {
        let trimmed = self.title?.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.flatMap { $0.isEmpty ? nil : $0 } ?? String(localized: "YouTube video")
    }

    private var fitsPlayer: Bool {
        self.browserUnavailableReason == nil && (self.sandbox == nil || self.sandbox == "scripts") &&
            self.stageWidth >= 200
    }

    private var canPlay: Bool {
        self.fitsPlayer && self.permitted && self.stageVisible && self.playbackAllowed()
    }

    private var playing: Bool {
        self.playback.activeCard == self.cardID
    }

    private func play() async {
        let intent = self.playback.claim()
        let allowed = await self.gateway?.allowsYouTubePlayback() ?? false
        guard !Task.isCancelled, self.stageVisible, self.playback.isCurrent(intent) else { return }
        self.permitted = allowed
        if self.canPlay, self.playback.start(self.cardID, intent: intent) { return }
        self.openURL(self.video.watch)
    }

    @ViewBuilder private var playGlyph: some View {
        let glyph = Image(systemName: self.fitsPlayer ? "play.fill" : "arrow.up.right").frame(width: 44, height: 44)
        if #available(iOS 26, *) {
            glyph.glassEffect(.regular.interactive(), in: .circle)
        } else {
            glyph.background(.regularMaterial, in: Circle())
        }
    }

    var body: some View {
        Group {
            if let cover {
                VStack(spacing: 0) {
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        Text(self.name)
                            .font(OpenClawChatTypography.footnoteSemiBold)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Link(destination: self.video.watch) {
                            HStack(spacing: 3) {
                                Text(verbatim: "YouTube")
                                Image(systemName: "arrow.up.right").accessibilityHidden(true)
                            }
                            .font(OpenClawChatTypography.footnote)
                            .frame(minHeight: 44)
                        }
                    }
                    .padding(.horizontal, 12)
                    Color.clear.aspectRatio(16 / 9, contentMode: .fit)
                        .frame(minHeight: 200)
                        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { self.stageWidth = $0 }
                        .onGeometryChange(for: Bool.self) { proxy in
                            guard let viewport = proxy.bounds(of: .scrollView) else { return true }
                            let stage = CGRect(origin: .zero, size: proxy.size)
                            let shown = stage.intersection(viewport)
                            return !shown.isNull && shown.width * shown.height * 2 > stage.width * stage.height
                        } action: { visible in
                            self.stageVisible = visible
                            if !visible { self.pendingTap?.cancel() }
                        }
                        .overlay {
                            if self.playing, self.canPlay {
                                YouTubePlayer(video: self.video)
                            } else {
                                Button {
                                    if self.fitsPlayer, self.stageVisible, self.playbackAllowed() {
                                        self.pendingTap?.cancel()
                                        self.pendingTap = Task { await self.play() }
                                    } else {
                                        self.openURL(self.video.watch)
                                    }
                                } label: {
                                    ZStack {
                                        GeometryReader { proxy in
                                            Image(uiImage: cover).resizable().scaledToFill()
                                                .frame(width: proxy.size.width, height: proxy.size.height)
                                                .clipped()
                                        }
                                        self.playGlyph
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(self.fitsPlayer
                                    ? String(localized: "Play video")
                                    : String(localized: "Open on YouTube"))
                                .accessibilityHint(self.fitsPlayer
                                    ? String(localized: "Opens YouTube if the video can't play here.")
                                    : "")
                            }
                        }
                }
                .background(.quaternary.opacity(0.5), in: .rect(cornerRadius: 12))
                .clipShape(.rect(cornerRadius: 12))
            } else {
                Link(destination: self.video.watch) {
                    HStack(spacing: 8) {
                        Image(systemName: "play.rectangle").accessibilityHidden(true)
                        Text(self.name).font(OpenClawChatTypography.callout)
                        Image(systemName: "arrow.up.right").accessibilityHidden(true)
                    }
                    .frame(minHeight: 44)
                }
            }
        }
        .task(id: self.video.cover) {
            guard let (data, response) = try? await YouTubeCoverLoader.session.data(from: self.video.cover),
                  (response as? HTTPURLResponse)?.statusCode == 200, response.url == self.video.cover,
                  response.mimeType == "image/jpeg", !Task.isCancelled else { return }
            self.cover = UIImage(data: data)
        }
        .onChange(of: self.canPlay) { _, allowed in if !allowed { self.playback.stop(self.cardID) } }
        .onDisappear {
            self.pendingTap?.cancel()
            self.playback.stop(self.cardID)
        }
    }
}

private final class YouTubeCoverLoader: NSObject, URLSessionTaskDelegate {
    static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        if let timeout = NativeTimeouts.overrideMilliseconds("chat.youTubeCover") {
            config.timeoutIntervalForRequest = Double(timeout) / 1000
            config.timeoutIntervalForResource = Double(timeout) / 1000
        }
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        return URLSession(configuration: config, delegate: YouTubeCoverLoader(), delegateQueue: nil)
    }()

    func urlSession(
        _: URLSession,
        task _: URLSessionTask,
        willPerformHTTPRedirection _: HTTPURLResponse,
        newRequest _: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void)
    {
        completionHandler(nil)
    }
}

private struct YouTubePlayer: UIViewRepresentable {
    let video: ChatYouTubeVideo

    func makeCoordinator() -> Coordinator {
        Coordinator(playerURL: self.video.player)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        var request = URLRequest(url: self.video.player)
        request.timeoutInterval = NativeTimeouts.seconds("chat.youTubePlayer", default: request.timeoutInterval)
        if let id = Bundle.main.bundleIdentifier {
            request.setValue("https://\(id.lowercased())/", forHTTPHeaderField: "Referer")
        }
        web.load(request)
        return web
    }

    func updateUIView(_: WKWebView, context _: Context) {}

    static func dismantleUIView(_ webView: WKWebView, coordinator _: Coordinator) {
        webView.stopLoading()
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        let playerURL: URL
        init(playerURL: URL) {
            self.playerURL = playerURL
        }

        func webView(_: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard action.targetFrame != nil, let url = action.request.url else { return .cancel }
            if action.targetFrame?.isMainFrame == true { return url == self.playerURL ? .allow : .cancel }
            return url.scheme == "https" && url.host == self.playerURL.host ? .allow : .cancel
        }
    }
}
#endif
