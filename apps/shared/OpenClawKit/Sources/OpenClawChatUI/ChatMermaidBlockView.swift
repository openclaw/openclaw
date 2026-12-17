#if canImport(WebKit) && (os(iOS) || os(macOS))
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

    @Environment(\.self) private var environment
    @Environment(\.displayScale) private var displayScale
    @Environment(\.colorScheme) private var colorScheme
    @State private var width = 0
    @State private var result: Result<ChatMermaidRenderedImage, ChatMermaidFailure>?
    @State private var token: UUID?
    @State private var renderSelection = ChatMermaidRenderSelection()
    @State private var showSource = false
    @State private var isHovered = false
    /// Keep the selected preview stable while rotation re-renders the inline diagram.
    @State private var expanded: PreviewSelection?

    private struct PreviewSelection: Identifiable {
        let id = UUID()
        let svg: String
        let background: String
    }

    var body: some View {
        ChatContentBlock(label: self.blockLabel) {
            #if os(iOS)
            if self.rendered != nil {
                Button { self.expand() } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .frame(width: ChatCopyButton.controlSize, height: ChatCopyButton.controlSize)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Expand diagram")
                .chatContentBlockAction()
            } else if self.result == nil {
                ProgressView().controlSize(.small)
            }
            #endif
            ChatCopyButton(text: self.source, label: "Copy diagram source", revealed: self.isHovered)
                .chatContentBlockAction()
            #if os(macOS)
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
            #endif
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
                #if os(iOS)
                ChatCodeBlockBody(
                    block: ChatCodeBlock(language: "mermaid", code: self.source, isComplete: true),
                    bodyScale: self.bodyScale)
                if self.result != nil {
                    Divider()
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.circle")
                        Text("Couldn’t render this diagram")
                        if self.canRetry {
                            Spacer()
                            Button("Try again") { self.render(self.request, retry: true) }
                        }
                    }
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, ChatContentBlockMetrics.inset)
                    .frame(minHeight: 44)
                }
                #else
                VStack(alignment: .leading, spacing: 8) {
                    self.status
                        .font(OpenClawChatTypography.caption)
                        .foregroundStyle(.secondary)
                    self.sourceView
                }
                .padding(.horizontal, ChatContentBlockMetrics.inset)
                .padding(.bottom, ChatContentBlockMetrics.inset)
                #endif
            }
        }
        .onGeometryChange(for: Int.self) { geometry in
            Int(geometry.size.width.rounded(.up))
        } action: { self.width = $0 }
        .onChange(of: self.request, initial: true) { _, request in self.render(request) }
        .onDisappear {
            self.renderSelection = ChatMermaidRenderSelection()
            self.cancel()
        }
        .onHover { self.isHovered = $0 }
        #if os(macOS)
        .sheet(item: self.$expanded) { self.preview($0) }
        #else
        .fullScreenCover(item: self.$expanded) { self.preview($0) }
        #endif
    }

    private var blockLabel: String? {
        #if os(iOS)
        self.rendered == nil ? "mermaid" : nil
        #else
        nil
        #endif
    }

    private func preview(_ selected: PreviewSelection) -> some View {
        ChatMermaidPreviewView(svg: selected.svg, background: selected.background, source: self.source)
    }

    private func expand() {
        guard let rendered = self.rendered else { return }
        self.expanded = PreviewSelection(
            svg: rendered.svg,
            background: self.cssColor(Self.surface))
    }

    #if os(iOS)
    static let surface = OpenClawChatTheme.contentBlock
    #else
    static let surface = OpenClawChatTheme.assistantBubble
    #endif

    private var sourceView: some View {
        ChatCodeBlockView(
            block: ChatCodeBlock(language: nil, code: self.source, isComplete: true),
            bodyScale: self.bodyScale)
    }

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

    private var request: ChatMermaidRequest? {
        guard self.width > 0 else { return nil }
        return ChatMermaidRequest(
            source: self.source,
            width: self.width,
            displayScale: self.displayScale,
            theme: ChatMermaidTheme(
                background: self.cssColor(Self.surface),
                foreground: self.cssColor(OpenClawChatTheme.assistantText),
                muted: self.cssColor(.secondary),
                border: self.cssColor(OpenClawChatTheme.divider),
                accent: self.cssColor(OpenClawChatTheme.accent),
                fontFamily: "sans-serif",
                darkMode: self.colorScheme == .dark))
    }

    private func cssColor(_ color: Color) -> String {
        let resolved = color.resolve(in: self.environment)
        return String(
            format: "#%02x%02x%02x",
            Int(resolved.red * 255),
            Int(resolved.green * 255),
            Int(resolved.blue * 255))
    }

    private func render(_ request: ChatMermaidRequest?, retry: Bool = false) {
        guard self.renderSelection.update(request, retry: retry) else { return }
        self.cancel()
        self.result = nil
        guard let request else { return }
        self.token = ChatMermaidRenderer.shared.render(request) { result in
            self.result = result
        }
    }

    private func cancel() {
        if let token = self.token {
            self.token = nil
            ChatMermaidRenderer.shared.cancel(token)
        }
    }
}

@MainActor
private struct ChatMermaidPreviewView: View {
    let svg: String
    let background: String
    let source: String
    @State private var showsSource = false
    @Environment(\.dismiss) private var dismiss
    @State private var failed = false

    var body: some View {
        #if os(iOS)
        NavigationStack {
            Group {
                if self.showsSource || self.failed {
                    ScrollView {
                        ChatCodeBlockBody(
                            block: ChatCodeBlock(language: "mermaid", code: self.source, isComplete: true),
                            bodyScale: 1)
                            .padding(.top)
                    }
                } else {
                    ChatMermaidSvgView(svg: self.svg, background: self.background, onFailure: { self.failed = true })
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(ChatMermaidBlockView.surface)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close diagram preview", systemImage: "xmark") { self.dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    ChatCopyButton(text: self.source, label: "Copy diagram source")
                }
                ToolbarItem(placement: .bottomBar) {
                    if !self.failed {
                        Picker("Diagram view", selection: self.$showsSource) {
                            Text("Diagram").tag(false)
                            Text("Source").tag(true)
                        }
                        .pickerStyle(.segmented)
                        .frame(idealWidth: 220)
                    }
                }
            }
        }
        #else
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
        #endif
    }
}

@MainActor
private struct ChatMermaidSvgView {
    let svg: String
    let background: String
    let onFailure: @MainActor () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onFailure: self.onFailure)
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
        // Script-free SVG stays an image; auto margins center short diagrams without clipping tall ones.
        view.loadHTMLString("""
        <!doctype html><html><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none';
        img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
        <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=8, user-scalable=yes">
        <style>
        html,body{margin:0;height:100%;background:\(self.background)}
        body{display:flex}
        img{display:block;width:100%;height:auto;margin:auto 0}
        </style>
        </head><body><img alt="" src="data:image/svg+xml;base64,\(encoded)"></body></html>
        """, baseURL: nil)
        return view
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        private let onFailure: @MainActor () -> Void
        init(onFailure: @escaping @MainActor () -> Void) {
            self.onFailure = onFailure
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
