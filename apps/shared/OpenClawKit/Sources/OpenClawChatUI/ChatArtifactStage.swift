#if os(iOS)
import Observation
import SwiftUI
import UIKit
import WebKit

struct ChatArtifact: Identifiable {
    enum Content {
        case widget(ChatInlineWidgetPage)
        case reader(ChatBlockReader)
    }

    let id = UUID()
    let title: String?
    let content: Content

    var widgetID: ChatInlineWidgetID? {
        guard case let .widget(page) = self.content else { return nil }
        return page.id
    }
}

@MainActor
@Observable
public final class OpenClawChatArtifactStage {
    private(set) var artifact: ChatArtifact?
    public private(set) var fillsWindow = false
    public var coversChat: Bool
    public private(set) var openRequest = 0

    public init(coversChat: Bool = false) {
        self.coversChat = coversChat
    }

    public var isPresented: Bool {
        self.artifact != nil
    }

    fileprivate var reader: ChatBlockReader? {
        guard case let .reader(reader)? = self.artifact?.content else { return nil }
        return reader
    }

    fileprivate var sheetItem: Binding<ChatBlockReader.Item?> {
        Binding(
            get: { self.coversChat ? self.reader?.item : nil },
            set: { if $0 == nil, self.coversChat { self.close() } })
    }

    func present(_ artifact: ChatArtifact) {
        let previous = self.artifact
        if case let .widget(page) = artifact.content {
            page.stage { [weak self, weak page] in
                guard let self, case let .widget(current)? = self.artifact?.content, current === page else { return }
                self.close()
            }
        }
        self.artifact = artifact
        self.retire(previous, replacedBy: artifact)
        self.reveal()
    }

    func reveal() {
        self.openRequest += 1
        self.dismissKeyboard()
    }

    fileprivate func toggleFill() {
        self.fillsWindow.toggle()
        if self.fillsWindow { self.dismissKeyboard() }
    }

    private func dismissKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    public func close() {
        let previous = self.artifact
        self.artifact = nil
        self.fillsWindow = false
        self.retire(previous, replacedBy: nil)
    }

    func closeWidget() {
        if self.artifact?.widgetID != nil { self.close() }
    }

    private func retire(_ previous: ChatArtifact?, replacedBy next: ChatArtifact?) {
        if case let .reader(reader)? = previous?.content {
            if case let .reader(current)? = next?.content, current === reader { return }
            reader.item = nil
        }
        guard case let .widget(page)? = previous?.content else { return }
        if case let .widget(current)? = next?.content, current === page { return }
        if let container = page.webView.superview,
           let picture = page.webView.snapshotView(afterScreenUpdates: false)
        {
            picture.frame = page.webView.frame
            container.addSubview(picture)
        }
        page.returnInline()
    }
}

extension EnvironmentValues {
    @Entry public var openClawChatArtifactStage: OpenClawChatArtifactStage?
    @Entry var chatArtifactStage: OpenClawChatArtifactStage?
}

@MainActor
private final class ChatArtifactLastItem {
    private var item: ChatBlockReader.Item?

    func current(_ reader: ChatBlockReader) -> ChatBlockReader.Item? {
        if let item = reader.item { self.item = item }
        return self.item
    }
}

public struct OpenClawChatArtifactView: View {
    public enum Placement: Equatable {
        case beside
        case cover
    }

    @Environment(\.openClawToastPresenter) private var toastPresenter
    private let stage: OpenClawChatArtifactStage
    private let placement: Placement
    @State private var artifact: ChatArtifact?
    @State private var lastItem = ChatArtifactLastItem()
    @State private var sharedImage: ChatInlineWidgetSharedImage?
    @State private var saveFailed = false

    public init(stage: OpenClawChatArtifactStage, placement: Placement) {
        self.stage = stage
        self.placement = placement
        _artifact = State(initialValue: stage.artifact)
    }

    public var body: some View {
        if case let .reader(reader)? = self.artifact?.content, let item = self.lastItem.current(reader) {
            ChatBlockReaderSheet(reader: reader, item: item, pane: self.stage)
                .id(self.artifact?.id)
                .onChange(of: self.stage.artifact?.id) { _, _ in self.follow() }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("chat-artifact")
        } else {
            self.widget
        }
    }

    private func follow() {
        if let next = self.stage.artifact { self.artifact = next }
    }

    private var widget: some View {
        NavigationStack {
            self.content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .ignoresSafeArea()
                .navigationTitle(Text(verbatim: self.artifact?.title ?? ""))
                .navigationBarTitleDisplayMode(.inline)
                .containerBackground(for: .navigation) { OpenClawChatTheme.background }
                .toolbar { self.toolbar }
        }
        .sheet(item: self.$sharedImage) { ChatInlineWidgetShareSheet(image: $0.image) }
        .alert("Widget export failed", isPresented: self.$saveFailed) {
            Button(role: .cancel) {} label: {
                Text("OK").font(OpenClawChatTypography.body)
            }
        } message: {
            Text("The widget image could not be captured.").font(OpenClawChatTypography.body)
        }
        .onChange(of: self.stage.artifact?.id) { _, _ in self.follow() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-artifact")
    }

    @ViewBuilder
    private var content: some View {
        if case let .widget(page)? = self.artifact?.content {
            ChatStagedWidgetDocument(page: page).id(self.artifact?.id)
        }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button(action: self.stage.close) {
                Image(systemName: "xmark")
            }
            .accessibilityLabel("Close")
            .accessibilityIdentifier("chat-widget-close")
        }
        if self.placement == .beside {
            ToolbarItem(placement: .primaryAction) { ChatArtifactFillButton(stage: self.stage) }
        }
        if case let .widget(page)? = self.artifact?.content {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Button { self.export(page, .copy) } label: {
                        Text("Copy image").font(OpenClawChatTypography.body)
                    }
                    Button { self.export(page, .save) } label: {
                        Text("Save image").font(OpenClawChatTypography.body)
                    }
                } label: {
                    Image(systemName: "ellipsis")
                }
                .accessibilityLabel("More options")
                .accessibilityIdentifier("chat-widget-more")
            }
        }
    }

    private func export(_ page: ChatInlineWidgetPage, _ action: ChatInlineWidgetSnapshotRequest.Action) {
        guard page.isStaged else { return }
        page.capture(action) { outcome in
            guard case let .success(_, image) = outcome else {
                guard let toastPresenter = self.toastPresenter else { return self.saveFailed = true }
                let text = action == .copy
                    ? String(localized: "Couldn’t copy the image.")
                    : String(localized: "Couldn’t save the image.")
                return toastPresenter.post(.failure(text, retry: { self.export(page, action) }))
            }
            switch action {
            case .copy:
                UIPasteboard.general.image = image
                self.toastPresenter?.post(.copied(String(localized: "Image copied")))
            case .save:
                self.sharedImage = ChatInlineWidgetSharedImage(image: image)
            }
        }
    }
}

struct ChatArtifactFillButton: View {
    let stage: OpenClawChatArtifactStage

    var body: some View {
        Button {
            self.stage.toggleFill()
        } label: {
            Image(systemName: self.stage.fillsWindow
                ? "arrow.down.right.and.arrow.up.left"
                : "arrow.up.left.and.arrow.down.right")
        }
        .accessibilityLabel(self.stage.fillsWindow ? Text("Show beside chat") : Text("Fill the window"))
        .accessibilityIdentifier("chat-artifact-fill")
    }
}

private struct ChatStagedWidgetDocument: UIViewRepresentable {
    let page: ChatInlineWidgetPage

    func makeCoordinator() -> ChatInlineWidgetPage {
        self.page
    }

    func makeUIView(context _: Context) -> ChatInlineWidgetContainer {
        let container = ChatInlineWidgetContainer()
        self.page.attach(to: container)
        return container
    }

    func updateUIView(_: ChatInlineWidgetContainer, context _: Context) {}

    static func dismantleUIView(_ container: ChatInlineWidgetContainer, coordinator page: ChatInlineWidgetPage) {
        guard page.webView.superview === container else { return }
        page.webView.removeFromSuperview()
    }
}

extension View {
    public func openClawChatArtifactCover(_ stage: OpenClawChatArtifactStage) -> some View {
        self
            .fullScreenCover(isPresented: Binding(
                get: { stage.coversChat && stage.isPresented && stage.reader == nil },
                set: { _ in }))
            {
                OpenClawChatArtifactView(stage: stage, placement: .cover)
            }
            .sheet(item: stage.sheetItem) { item in
                    if let reader = stage.reader { ChatBlockReaderSheet(reader: reader, item: item) }
                }
    }
}
#endif
