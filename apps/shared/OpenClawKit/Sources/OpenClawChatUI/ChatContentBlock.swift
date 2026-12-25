import OpenClawKit
import SwiftUI

@MainActor
struct ChatContentBlock<Actions: View, Content: View>: View {
    let label: String?
    let showsHeader: Bool
    let actions: Actions
    let content: Content
    @Environment(\.openClawChatContentBlockNested) private var isNested

    init(
        label: String? = nil,
        @ViewBuilder actions: () -> Actions,
        @ViewBuilder content: () -> Content)
    {
        self.label = label
        self.showsHeader = true
        self.actions = actions()
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if self.showsHeader {
                HStack(spacing: 0) {
                    if let label = self.label {
                        Text(verbatim: label)
                            .font(OpenClawChatTypography.caption2)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    self.actions
                        #if os(iOS)
                            .font(OpenClawChatTypography.footnote)
                        #endif
                }
                .foregroundStyle(.secondary)
                .padding(.leading, ChatContentBlockMetrics.inset)
                .padding(.trailing, ChatContentBlockMetrics.actionTrailingInset)
                .frame(height: ChatContentBlockMetrics.headerHeight)
            }
            self.content
                .environment(\.openClawChatContentBlockNested, true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ChatContentBlockMetrics.surface(nested: self.isNested))
        .clipShape(self.shape)
        #if os(macOS)
        .overlay(self.shape.strokeBorder(Color.white.opacity(0.08), lineWidth: 1))
        #endif
    }

    private var shape: RoundedRectangle {
        RoundedRectangle(
            cornerRadius: self.isNested ? ChatContentBlockMetrics.nestedCornerRadius : ChatContentBlockMetrics
                .cornerRadius,
            style: .continuous)
    }
}

extension ChatContentBlock where Actions == EmptyView {
    init(@ViewBuilder content: () -> Content) {
        self.label = nil
        self.showsHeader = false
        self.actions = EmptyView()
        self.content = content()
    }
}

enum ChatContentBlockMetrics {
    static let fade: CGFloat = 40

    #if os(iOS)
    static let cornerRadius: CGFloat = 14
    static let nestedCornerRadius: CGFloat = 10
    static let headerHeight: CGFloat = 34
    static let inset = OpenClawChatTypography.Reading.cardPadding
    static let actionTrailingInset: CGFloat = 4
    static let actionFootprint: CGFloat = 32
    static func surface(nested: Bool) -> AnyShapeStyle {
        nested
            ? AnyShapeStyle(Color(uiColor: OpenClawIOSBrand.raisedSurface))
            : AnyShapeStyle(OpenClawChatTheme.contentBlock)
    }
    #else
    static let cornerRadius: CGFloat = 12
    static let nestedCornerRadius: CGFloat = 12
    static let headerHeight: CGFloat = 28
    static let inset: CGFloat = 10
    static let actionTrailingInset: CGFloat = 2
    static func surface(nested _: Bool) -> AnyShapeStyle {
        OpenClawChatTheme.subtleCard
    }
    #endif

    static let edgeShade: CGFloat = 14

    static func hiddenEdges(
        contentOffset: CGFloat,
        containerWidth: CGFloat,
        contentWidth: CGFloat) -> (leading: Bool, trailing: Bool)
    {
        (contentOffset > 1, contentOffset + containerWidth < contentWidth - 1)
    }
}

extension View {
    @ViewBuilder
    func chatContentBlockAction() -> some View {
        #if os(iOS)
        self.padding((ChatContentBlockMetrics.actionFootprint - ChatCopyButton.controlSize) / 2)
        #else
        self
        #endif
    }
}

@MainActor
struct ChatContentBlockScroller<Content: View>: View {
    var shadesEdges = false
    @ViewBuilder let content: Content

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            self.content
                .padding(.horizontal, ChatContentBlockMetrics.inset)
        }
        .modifier(ChatHorizontalOverflowFade(shadesEdges: self.shadesEdges))
    }
}

struct ChatHorizontalOverflowFade: ViewModifier {
    /// Also darkens the edge itself, for content that can leave blank space there.
    var shadesEdges = false
    @Environment(\.colorScheme) private var colorScheme
    @State private var fadesLeading = false
    @State private var fadesTrailing = false

    func body(content: Content) -> some View {
        content
            .onScrollGeometryChange(for: [Bool].self) { geometry in
                let edges = ChatContentBlockMetrics.hiddenEdges(
                    contentOffset: geometry.contentOffset.x + geometry.contentInsets.leading,
                    containerWidth: geometry.containerSize.width,
                    contentWidth: geometry.contentSize.width)
                return [edges.leading, edges.trailing]
            } action: { _, edges in
                self.fadesLeading = edges[0]
                self.fadesTrailing = edges[1]
            }
            .mask {
                HStack(spacing: 0) {
                    LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: .trailing)
                        .frame(width: self.fadesLeading ? ChatContentBlockMetrics.fade : 0)
                    Rectangle()
                    LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                        .frame(width: self.fadesTrailing ? ChatContentBlockMetrics.fade : 0)
                }
            }
            .overlay {
                if self.shadesEdges {
                    HStack(spacing: 0) {
                        self.shade(from: .leading, to: .trailing).opacity(self.fadesLeading ? 1 : 0)
                        Spacer(minLength: 0)
                        self.shade(from: .trailing, to: .leading).opacity(self.fadesTrailing ? 1 : 0)
                    }
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                }
            }
    }

    private func shade(from edge: UnitPoint, to center: UnitPoint) -> some View {
        LinearGradient(
            colors: [.black.opacity(self.colorScheme == .dark ? 0.4 : 0.08), .clear],
            startPoint: edge,
            endPoint: center)
            .frame(width: ChatContentBlockMetrics.edgeShade)
    }
}

extension EnvironmentValues {
    @Entry var openClawChatContentBlockNested: Bool = false
}
