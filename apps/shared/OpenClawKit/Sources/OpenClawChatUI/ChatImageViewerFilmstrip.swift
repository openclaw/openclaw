#if os(iOS)
import SwiftUI
import UIKit

struct ChatImageViewerFilmstrip: View {
    static let hitSize: CGFloat = 44

    let chrome: ChatImageViewerChrome
    let loadVisible: @MainActor ([Int]) async -> Void
    @State private var visibleIndices: [Int] = []
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// A single image has no row.
    static func isShown(count: Int) -> Bool {
        count > 1
    }

    /// What VoiceOver reads for the thumbnail at `index`.
    static func accessibilityLabel(index: Int, count: Int) -> String {
        String(format: String(localized: "Image %lld of %lld"), Int64(index + 1), Int64(count))
    }

    var body: some View {
        let count = self.chrome.strip.count
        GeometryReader { geometry in
            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(spacing: 0) {
                        ForEach(0..<count, id: \.self) { index in
                            self.thumbnail(index, count: count)
                                .id(index)
                        }
                    }
                    .scrollTargetLayout()
                    .padding(.horizontal, 16)
                    // Centered while the row fits; it scrolls once it does not.
                    .frame(minWidth: geometry.size.width)
                }
                .scrollBounceBehavior(.basedOnSize)
                .onScrollTargetVisibilityChange(idType: Int.self, threshold: 0.05) { self.visibleIndices = $0 }
                .task(id: self.visibleIndices) { await self.loadVisible(self.visibleIndices) }
                .onAppear { proxy.scrollTo(self.chrome.stripIndex, anchor: .center) }
                .onChange(of: self.chrome.stripIndex) { _, index in
                    if self.reduceMotion {
                        proxy.scrollTo(index, anchor: .center)
                    } else {
                        withAnimation(.easeOut(duration: 0.25)) { proxy.scrollTo(index, anchor: .center) }
                    }
                }
            }
        }
        .frame(height: Self.hitSize)
        .padding(.vertical, 8)
    }

    private func thumbnail(_ index: Int, count: Int) -> some View {
        let selected = index == self.chrome.stripIndex
        return Button {
            self.chrome.selectStrip(index)
        } label: {
            ZStack {
                if let image = self.chrome.strip[index] {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                } else {
                    // The transcript skeleton's faint ink until a page brings the pixels.
                    OpenClawChatTheme.assistantText.opacity(0.07)
                }
            }
            .frame(width: selected ? 54 : 40, height: Self.hitSize)
            .clipShape(.rect(cornerRadius: 8))
            .padding(.horizontal, selected ? 8 : 2)
            .animation(self.reduceMotion ? nil : .easeOut(duration: 0.2), value: selected)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Self.accessibilityLabel(index: index, count: count))
        .accessibilityAddTraits(selected ? [.isImage, .isSelected] : .isImage)
        .accessibilityIdentifier("chat-image-viewer-thumbnail-\(index)")
    }
}
#endif
