#if canImport(WebKit) && (os(iOS) || os(macOS))
import OpenClawKit
import SwiftUI
import WebKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

@MainActor
struct ChatMermaidBlockView: View {
    let source: String
    var bodyScale: CGFloat = 1
    var isAnswer = false

    @Environment(\.self) private var environment
    @Environment(\.displayScale) private var displayScale
    @Environment(\.colorScheme) private var colorScheme
    @State private var width = 0
    @State private var result: Result<ChatMermaidRenderedImage, ChatMermaidFailure>?
    @State private var token: UUID?
    @State private var renderSelection = ChatMermaidRenderSelection()
    #if os(macOS)
    @State private var showSource = false
    @State private var isHovered = false
    /// Keep the selected preview stable while rotation re-renders the inline diagram.
    @State private var expanded: PreviewSelection?

    private struct PreviewSelection: Identifiable {
        let id = UUID()
        let svg: String
        let background: String
    }
    #else
    @Environment(\.openClawChatBlockReader) private var reader
    @Environment(\.openClawChatBlockReply) private var reply
    @Environment(\.openClawChatCodeOffset) private var codeOffset
    @Environment(\.openClawChatCodeIsReasoning) private var isReasoning
    @ScaledMetric(relativeTo: .body) private var sourceLineHeight: CGFloat = 20

    static let sourceLines = 11
    private static let clippedHeight: CGFloat = 212
    private static let clippedScale = 0.8
    private static let wholeHeight: CGFloat = 240
    private static let readableScale = 0.75
    #endif

    var body: some View {
        self.block
            .onGeometryChange(for: Int.self) { geometry in
                Int(geometry.size.width.rounded(.up))
            } action: { self.width = $0 }
            .onChange(of: self.request, initial: true) { _, request in self.render(request) }
            .onDisappear {
                self.renderSelection = ChatMermaidRenderSelection()
                self.cancel()
            }
    }

    #if os(macOS)
    private var block: some View {
        ChatContentBlock {
            ChatCopyButton(text: self.source, label: "Copy diagram source", revealed: self.isHovered)
                .chatContentBlockAction()
            Menu {
                Button {
                    ChatPasteboard.copy(self.source)
                } label: {
                    Text("Copy diagram source").font(OpenClawChatTypography.body)
                }
                Button {
                    self.showSource.toggle()
                } label: {
                    if self.showSource {
                        Text("View diagram").font(OpenClawChatTypography.body)
                    } else {
                        Text("View source").font(OpenClawChatTypography.body)
                    }
                }
                Button {
                    self.expand()
                } label: {
                    Text("Expand diagram").font(OpenClawChatTypography.body)
                }
                .disabled(self.rendered == nil)
                if self.canRetry {
                    Button {
                        self.render(self.request, retry: true)
                    } label: {
                        Text("Retry diagram").font(OpenClawChatTypography.body)
                    }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .frame(width: ChatCopyButton.controlSize, height: ChatCopyButton.controlSize)
            }
            .accessibilityLabel("Diagram options")
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .help("Diagram options")
            .chatContentBlockAction()
        } content: {
            if self.showSource {
                self.sourceView
                    .padding(.horizontal, ChatContentBlockMetrics.inset)
                    .padding(.bottom, ChatContentBlockMetrics.inset)
            } else if let rendered = self.rendered {
                Button {
                    self.expand()
                } label: {
                    OpenClawPlatformImageFactory.image(rendered.image)
                        .resizable()
                        .aspectRatio(rendered.size.width / rendered.size.height, contentMode: .fit)
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, ChatContentBlockMetrics.inset)
                        .padding(.bottom, ChatContentBlockMetrics.inset)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Mermaid diagram")
                .accessibilityHint("Expand diagram")
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    self.status
                        .font(OpenClawChatTypography.caption)
                        .foregroundStyle(.secondary)
                    self.sourceView
                }
                .padding(.horizontal, ChatContentBlockMetrics.inset)
                .padding(.bottom, ChatContentBlockMetrics.inset)
            }
        }
        .onHover { self.isHovered = $0 }
        .sheet(item: self.$expanded) { self.preview($0) }
    }

    private func preview(_ selected: PreviewSelection) -> some View {
        ChatMermaidPreviewView(svg: selected.svg, background: selected.background)
    }

    private func expand() {
        guard let rendered = self.rendered else { return }
        self.expanded = PreviewSelection(
            svg: rendered.svg,
            background: self.cssColor(Self.surface))
    }

    private var sourceView: some View {
        ChatCodeBlockView(
            block: ChatCodeBlock(language: nil, code: self.source, isComplete: true),
            bodyScale: self.bodyScale)
    }

    @ViewBuilder
    private var status: some View {
        if self.result == nil {
            Text("Rendering diagram…")
        } else if self.canRetry {
            Text(
                "Diagram temporarily unavailable. Use the menu to retry, or read and copy its source.")
        } else {
            Text(
                "Diagram unavailable. Check the syntax or simplify the diagram. You can still read or copy its source.")
        }
    }
    #else
    private var block: some View {
        Group {
            if let rendered = self.rendered {
                self.drawing(rendered)
            } else {
                self.pendingSource
            }
        }
        .onChange(of: self.source, initial: true) { self.updateReader() }
        .onChange(of: self.rendered?.svg) { self.updateReader() }
        .onChange(of: self.failure) { self.updateReader() }
        .onChange(of: self.reply) { self.updateReader() }
    }

    private func updateReader() {
        self.reader?.follow(
            self.codeBlock,
            from: self.readerSource,
            drawing: self.rendered.map(Self.readerDrawing),
            failure: self.readerFailure)
    }

    private var failure: String? {
        guard case let .failure(error)? = self.result else { return nil }
        if self.source.allSatisfy(\.isWhitespace) { return String(localized: "This diagram is empty.") }
        return switch error {
        case .rendering(_, retryable: false): String(localized: "Couldn’t render this diagram. Check its syntax.")
        case .invalidRequest, .tooLarge: String(localized: "This diagram is too large to render. Simplify or split it.")
        default: String(localized: "Couldn’t render this diagram")
        }
    }

    private var readerSource: ChatBlockReader.Source {
        ChatBlockReader.Source(reply: self.reply, isReasoning: self.isReasoning, index: self.codeOffset)
    }

    private var codeBlock: ChatCodeBlock {
        ChatCodeBlock(language: "mermaid", code: self.source, isComplete: true)
    }

    private func drawing(_ rendered: ChatMermaidRenderedImage) -> some View {
        let isClipped = rendered.size.height > Self.wholeHeight
        let isPartial = isClipped || rendered.scale < Self.readableScale
        let scale = isClipped && rendered.scale == 1 ? Self.clippedScale : 1
        let bitmap = rendered.image.size
        return Button {
            self.reader?.open(
                self.codeBlock,
                from: self.readerSource,
                drawing: Self.readerDrawing(rendered),
                isShort: !isPartial)
        } label: {
            ChatContentBlock {
                OpenClawPlatformImageFactory.image(rendered.image)
                    .resizable()
                    .frame(
                        width: rendered.size.width * scale,
                        height: rendered.size.width * scale * bitmap.height / bitmap.width)
                    .padding(.vertical, ChatContentBlockMetrics.inset)
                    .frame(
                        maxWidth: .infinity,
                        minHeight: isClipped ? nil : self.sourceHeight(isPartial: isPartial),
                        maxHeight: isClipped ? Self.clippedHeight : nil,
                        alignment: isClipped ? .top : .center)
                    .clipped()
                    .modifier(ChatBlockClipFade(isClipped: isClipped))
                if isPartial {
                    ChatBlockFooterLabel(title: String(localized: "Show full diagram"))
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Mermaid diagram")
        .accessibilityHint("Expand diagram")
        .accessibilityAction(named: "Copy diagram source") { ChatPasteboard.copy(self.source) }
    }

    private func sourceHeight(isPartial: Bool) -> CGFloat {
        let lines = self.codeBlock.lineCount
        let text = CGFloat(min(lines, Self.sourceLines)) * self.sourceLineHeight * self.bodyScale
        let top = ChatContentBlockMetrics.headerHeight + ChatCodeBlockBody.topInset
        let bottom = lines > Self.sourceLines ? 0 : ChatContentBlockMetrics.inset
        return top + text + bottom - (isPartial ? ChatBlockFooterLabel.height : 0)
    }

    @ViewBuilder
    private var pendingSource: some View {
        let lines = self.codeBlock.lineCount
        let isClipped = lines > Self.sourceLines
        ChatContentBlock(label: self.codeBlock.language) {
            ChatCopyButton(text: self.source, label: "Copy diagram source")
                .chatContentBlockAction()
        } content: {
            ChatCodeBlockBody(
                block: isClipped ? self.codeBlock.head(Self.sourceLines) : self.codeBlock,
                bodyScale: self.bodyScale,
                isAnswer: self.isAnswer,
                clippedLines: isClipped ? Self.sourceLines : nil)
                .modifier(ChatClippedSourceTap(
                    block: isClipped ? self.codeBlock : nil,
                    source: self.readerSource,
                    failure: self.readerFailure))
            if let failure = self.failure {
                HStack(spacing: 6) {
                    Text(verbatim: failure)
                        .font(OpenClawChatTypography.footnote)
                    Spacer(minLength: 0)
                    if self.canRetry {
                        Button {
                            self.render(self.request, retry: true)
                        } label: {
                            Text("Try again").font(OpenClawChatTypography.footnoteSemiBold)
                                .frame(minHeight: ChatBlockFooterLabel.height)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .foregroundStyle(.secondary)
                .padding(.horizontal, ChatContentBlockMetrics.inset)
                .frame(minHeight: ChatBlockFooterLabel.height)
                if isClipped {
                    ChatBlockFooter(title: ChatCodeBlock.showAllLines(lines)) {
                        self.reader?.open(
                            self.codeBlock,
                            from: self.readerSource,
                            failure: self.readerFailure,
                            isShort: false)
                    }
                }
            }
        }
    }

    private static func readerDrawing(_ rendered: ChatMermaidRenderedImage) -> ChatBlockReader.Drawing {
        let background = /<rect x="0" y="0" width="100%" height="100%"[^>]*\/>/
        return .init(svg: rendered.svg.replacing(background, with: "", maxReplacements: 1), isDark: rendered.isDark)
    }

    private var readerFailure: ChatBlockReader.Failure? {
        self.failure.map { text in
            .init(text: text, retry: self.canRetry ? { self.render(self.request, retry: true) } : nil)
        }
    }
    #endif

    #if os(iOS)
    static var surface: Color {
        OpenClawChatTheme.contentBlock
    }

    private static var lines: Color {
        Color(uiColor: OpenClawIOSBrand.tertiaryText)
    }

    private static let visibleHeight: Double? = 280
    #else
    static let surface = OpenClawChatTheme.assistantBubble
    private static let lines = Color.secondary
    private static let visibleHeight: Double? = nil
    #endif

    private var rendered: ChatMermaidRenderedImage? {
        guard case let .success(image)? = self.result else { return nil }
        return image
    }

    private var canRetry: Bool {
        guard case let .failure(error)? = self.result else { return false }
        switch error {
        case .busy, .unavailable, .timedOut, .invalidResult: return true
        case let .rendering(_, retryable): return retryable
        case .invalidRequest, .tooLarge: return false
        }
    }

    private var request: ChatMermaidRequest? {
        guard self.width > 0 else { return nil }
        return ChatMermaidRequest(
            source: self.source,
            width: self.width,
            displayScale: self.displayScale,
            theme: ChatMermaidTheme(
                background: self.cssColor(Self.surface),
                foreground: self.cssColor(OpenClawChatTheme.assistantText),
                muted: self.cssColor(Self.lines),
                border: self.cssColor(OpenClawChatTheme.divider),
                accent: self.cssColor(OpenClawChatTheme.accent),
                fontFamily: "sans-serif",
                darkMode: self.colorScheme == .dark),
            visibleHeight: Self.visibleHeight)
    }

    private func cssColor(_ color: Color) -> String {
        let resolved = color.resolve(in: self.environment)
        return String(
            format: "#%02x%02x%02x",
            Int((resolved.red * 255).rounded()),
            Int((resolved.green * 255).rounded()),
            Int((resolved.blue * 255).rounded()))
    }

    private func render(_ request: ChatMermaidRequest?, retry: Bool = false) {
        guard self.renderSelection.update(request, retry: retry) else { return }
        self.cancel()
        self.result = nil
        guard let request else { return }
        self.start(request) { result in
            #if os(iOS)
            self.settle(result, for: request)
            #else
            self.result = result
            #endif
        }
    }

    private func start(_ request: ChatMermaidRequest, completion: @escaping ChatMermaidRenderer.Completion) {
        if let token = ChatMermaidRenderer.shared.render(request, completion: completion) {
            self.token = token
        }
    }

    #if os(iOS)
    private func settle(
        _ result: Result<ChatMermaidRenderedImage, ChatMermaidFailure>,
        for request: ChatMermaidRequest)
    {
        guard case let .success(original) = result, original.scale < Self.readableScale,
              let source = ChatMermaidSource.upright(request.source)
        else {
            self.result = result
            return
        }
        var upright = request
        upright.source = source
        self.start(upright) { redrawn in
            if case let .success(image) = redrawn, image.scale > original.scale {
                self.result = redrawn
            } else {
                self.result = result
            }
        }
    }
    #endif

    private func cancel() {
        if let token = self.token {
            self.token = nil
            ChatMermaidRenderer.shared.cancel(token)
        }
    }
}

#if os(macOS)
@MainActor
private struct ChatMermaidPreviewView: View {
    let svg: String
    let background: String
    @Environment(\.dismiss) private var dismiss
    @State private var failed = false

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Spacer()
                Button {
                    self.dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close diagram preview")
                .keyboardShortcut(.cancelAction)
            }
            if self.failed {
                Text("Diagram preview unavailable")
                    .font(OpenClawChatTypography.body)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ChatMermaidSvgView(svg: self.svg, background: self.background, onFailure: { self.failed = true })
            }
        }
        .background(ChatMermaidBlockView.surface)
        .frame(minWidth: 500, idealWidth: 900, minHeight: 350, idealHeight: 600)
        // Mac sheets default to a form width; fit both axes so Expand honors the ideal size.
        .presentationSizing(.fitted)
    }
}
#endif

@MainActor
struct ChatMermaidSvgView {
    let svg: String
    let background: String
    var onLoad: @MainActor () -> Void = {}
    let onFailure: @MainActor () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onLoad: self.onLoad, onFailure: self.onFailure)
    }

    func makeWebView(coordinator: Coordinator) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = coordinator
        view.allowsLinkPreview = false
        view.underPageBackgroundColor = .clear
        #if os(macOS)
        view.allowsMagnification = true
        #else
        view.isOpaque = false
        view.backgroundColor = .clear
        #endif
        let encoded = Data(self.svg.utf8).base64EncodedString()
        #if os(macOS)
        let layout = "img{display:block;width:100%;height:auto;margin:auto 0}"
        #else
        let layout = "body{display:block;padding:8px 16px 32px}img{display:block;max-width:100%;margin:0 auto}"
        #endif
        view.loadHTMLString("""
        <!doctype html><html><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none';
        img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
        <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=8, user-scalable=yes">
        <style>
        html,body{margin:0;height:100%;background:\(self.background)}
        body{display:flex}
        \(layout)
        </style>
        </head><body><img alt="" src="data:image/svg+xml;base64,\(encoded)"></body></html>
        """, baseURL: nil)
        return view
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        private let onLoad: @MainActor () -> Void
        private let onFailure: @MainActor () -> Void
        init(onLoad: @escaping @MainActor () -> Void, onFailure: @escaping @MainActor () -> Void) {
            self.onLoad = onLoad
            self.onFailure = onFailure
        }

        func webView(_: WKWebView, didFinish _: WKNavigation!) {
            self.onLoad()
        }

        func webViewWebContentProcessDidTerminate(_: WKWebView) {
            self.onFailure()
        }

        func webView(_: WKWebView, didFail _: WKNavigation!, withError _: any Error) {
            self.onFailure()
        }

        func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError _: any Error) {
            self.onFailure()
        }
    }
}

#if os(macOS)
extension ChatMermaidSvgView: NSViewRepresentable {
    func makeNSView(context: Context) -> WKWebView {
        self.makeWebView(coordinator: context.coordinator)
    }

    func updateNSView(_: WKWebView, context: Context) {}
    static func dismantleNSView(_ view: WKWebView, coordinator: Coordinator) {
        view.navigationDelegate = nil
        view.stopLoading()
    }
}
#else
extension ChatMermaidSvgView: UIViewRepresentable {
    func makeUIView(context: Context) -> WKWebView {
        self.makeWebView(coordinator: context.coordinator)
    }

    func updateUIView(_: WKWebView, context: Context) {}
    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.navigationDelegate = nil
        view.stopLoading()
    }
}
#endif
#endif
