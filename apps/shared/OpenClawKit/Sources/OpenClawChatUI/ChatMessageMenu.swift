#if os(iOS)
import SwiftUI

private struct HeldMessage {
    let message: OpenClawChatMessage
    let frame: CGRect
    let trailing: Bool
    let preview: AnyView
    let actions: AnyView
}

extension EnvironmentValues {
    @Entry fileprivate var heldMessage: Binding<HeldMessage?>?
}

struct ChatMessageMenuSource<Source: View, Actions: View>: View {
    let source: Source
    let message: OpenClawChatMessage
    @ViewBuilder let actions: () -> Actions
    @Environment(\.heldMessage) private var selection
    @Environment(\.openClawChatPeer) private var peer
    @Environment(\.openClawChatUserAccent) private var accent
    @Environment(\.openClawChatColumn) private var column
    @State private var measuring = false

    var body: some View {
        if let selection, self.message.transcriptMessageID != nil {
            self.source
                .gesture(MessageHold { self.measuring = true })
                .gesture(MessageSecondaryClick { self.measuring = true })
                .accessibilityElement(children: .contain)
                .accessibilityAction(named: Text("Message Actions")) { self.measuring = true }
                .accessibilityActions(self.actions)
                .onGeometryChange(for: CGRect?.self) { [measuring] proxy in
                    measuring ? proxy.frame(in: .global) : nil
                } action: { frame in
                    guard let frame else { return }
                    self.measuring = false
                    selection.wrappedValue = self.heldMessage(in: frame)
                }
        } else if let reply = self.reply {
            self.source.chatActionContextMenu(items: self.actions) { reply }
                .accessibilityActions(self.actions)
        } else {
            self.source.chatActionContextMenu(items: self.actions)
        }
    }

    private var reply: ChatReplyMenuPreview? {
        guard self.message.role.lowercased() == "assistant" else { return nil }
        let text = ChatMessageVisibleText.visibleText(in: self.message)
        return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : ChatReplyMenuPreview(text: text)
    }

    private func heldMessage(in frame: CGRect) -> HeldMessage {
        let preview = if let reply = self.reply {
            AnyView(reply.clipShape(.rect(cornerRadius: ChatUIConstants.bubbleCorner)))
        } else {
            AnyView(self.source
                .frame(maxWidth: frame.width)
                .environment(\.openClawChatColumn, self.column)
                .environment(\.openClawChatPeer, self.peer)
                .environment(\.openClawChatUserAccent, self.accent))
        }
        return HeldMessage(
            message: self.message,
            frame: frame,
            trailing: self.message.role.lowercased() == "user" && self.peer == nil,
            preview: preview,
            actions: AnyView(self.actions()))
    }
}

private struct MessageHold: UIGestureRecognizerRepresentable {
    let open: () -> Void

    func makeUIGestureRecognizer(context: Context) -> UILongPressGestureRecognizer {
        let hold = UILongPressGestureRecognizer()
        hold.minimumPressDuration = 0.32
        return hold
    }

    func handleUIGestureRecognizerAction(_ hold: UILongPressGestureRecognizer, context: Context) {
        if hold.state == .began { self.open() }
    }
}

private struct MessageSecondaryClick: UIGestureRecognizerRepresentable {
    let open: () -> Void

    func makeUIGestureRecognizer(context: Context) -> UITapGestureRecognizer {
        let click = UITapGestureRecognizer()
        click.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.indirectPointer.rawValue)]
        click.buttonMaskRequired = .secondary
        return click
    }

    func handleUIGestureRecognizerAction(_ click: UITapGestureRecognizer, context: Context) {
        self.open()
    }
}

struct ChatMessageMenuPresenter: ViewModifier {
    let viewModel: OpenClawChatViewModel
    let more: (OpenClawChatMessage) -> Void
    @State private var selection: HeldMessage?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .environment(\.heldMessage, self.viewModel.canOfferMessageReactions ? self.$selection : nil)
            .accessibilityHidden(self.selection != nil)
            .overlay {
                if let selection = self.selection {
                    ChatMessageMenu(
                        held: selection,
                        viewModel: self.viewModel,
                        dismiss: { self.selection = nil },
                        more: {
                            self.selection = nil
                            self.more(selection.message)
                        })
                        .onChange(of: self.viewModel.canReact(to: selection.message)) { _, allowed in
                            if !allowed { self.selection = nil }
                        }
                        .onChange(of: self.viewModel.reactionContextID) { self.selection = nil }
                        .onChange(of: self.viewModel.sessionKey) { self.selection = nil }
                        .onChange(of: self.viewModel.sessionId) { self.selection = nil }
                        .transition(.opacity)
                }
            }
            .animation(self.reduceMotion ? nil : .snappy(duration: 0.22), value: self.selection != nil)
            .sensoryFeedback(.impact(weight: .medium), trigger: self.selection != nil) { _, shown in shown }
            .onDisappear { self.selection = nil }
    }
}

private struct ChatMessageMenu: View {
    let held: HeldMessage
    let viewModel: OpenClawChatViewModel
    let dismiss: () -> Void
    let more: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.layoutDirection) private var layoutDirection
    @AccessibilityFocusState private var focused: Bool

    var body: some View {
        GeometryReader { proxy in
            let origin = proxy.frame(in: .global).origin
            let frame = self.held.frame.offsetBy(dx: -origin.x, dy: -origin.y)
            let width = min(proxy.size.width, max(324, frame.width))
            let height = proxy.size.height
            let trailing = self.held.trailing
            let alignment: Alignment = trailing ? .topTrailing : .topLeading
            let onRight = trailing == (self.layoutDirection == .leftToRight)
            let edge = onRight ? proxy.size.width - frame.maxX : frame.minX
            let inset = max(0, min(edge, proxy.size.width - width))
            let canReact = self.viewModel.canReact(to: self.held.message)
            let bar: CGFloat = canReact ? 64 : 0
            let previewHeight = max(44, min(height * 0.4, height - bar - 120))
            Color.clear.overlay(alignment: alignment) {
                VStack(alignment: trailing ? .trailing : .leading, spacing: 10) {
                    if canReact { self.palette }
                    self.held.preview
                        .frame(maxHeight: previewHeight, alignment: .top)
                        .fixedSize(horizontal: false, vertical: true)
                        .clipped()
                        .allowsHitTesting(false)
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("chat-held-message")
                    self.actions
                }
                .frame(width: width, alignment: alignment)
                .padding(trailing ? .trailing : .leading, inset)
                .alignmentGuide(.top) { size in
                    -max(0, min(frame.minY - bar, height - size.height))
                }
                .transition(self.reduceMotion ? .opacity : .scale(
                    scale: 0.94,
                    anchor: trailing ? .trailing : .leading))
            }
        }
        .padding(12)
        .background {
            let shade = self.colorScheme == .light
                ? OpenClawChatTheme.assistantText : Color(uiColor: OpenClawChatTheme.canvasUIColor)
            Rectangle().fill(.thinMaterial)
                .overlay(shade.opacity(0.18))
                .ignoresSafeArea()
                .onTapGesture(perform: self.dismiss)
                .accessibilityHidden(true)
        }
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape, self.dismiss)
        .onAppear { self.focused = true }
    }

    private var palette: some View {
        HStack(spacing: 0) {
            ChatReactionChoices(viewModel: self.viewModel, message: self.held.message, compact: true) { emoji in
                self.dismiss()
                Task { await self.viewModel.toggleMessageReaction(message: self.held.message, emoji: emoji) }
            }
            Button(action: self.more) {
                Image(systemName: "plus")
                    .font(OpenClawChatTypography.body)
                    .frame(width: 36, height: 36)
                    .background(OpenClawChatTheme.subtleCard, in: Circle())
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(Text("More…"))
            .accessibilityIdentifier("chat-reaction-more")
        }
        .buttonStyle(.plain)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .padding(.horizontal, 8)
        .frame(maxWidth: 324, minHeight: 54)
        .modifier(MenuSurface(shape: Capsule()))
        .accessibilityFocused(self.$focused)
    }

    private var actions: some View {
        let rows = VStack(spacing: 0) { self.held.actions }
            .buttonStyle(MenuActionStyle(dismiss: self.dismiss))
        return ViewThatFits(in: .vertical) {
            rows.fixedSize(horizontal: false, vertical: true)
            ScrollView { rows }
        }
        .frame(maxWidth: 260)
        .modifier(MenuSurface(shape: RoundedRectangle(cornerRadius: 24)))
    }
}

private struct MenuSurface<S: Shape>: ViewModifier {
    let shape: S

    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular, in: self.shape)
        } else {
            content.background(.thickMaterial, in: self.shape)
        }
    }
}

private struct MenuActionStyle: PrimitiveButtonStyle {
    let dismiss: () -> Void

    func makeBody(configuration: Configuration) -> some View {
        Button {
            self.dismiss()
            configuration.trigger()
        } label: {
            configuration.label
                .labelStyle(MenuLabelStyle())
                .font(OpenClawChatTypography.body)
                .padding(.horizontal, 18)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private struct MenuLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack {
            configuration.title
            Spacer(minLength: 12)
            configuration.icon
        }
    }
}
#endif
