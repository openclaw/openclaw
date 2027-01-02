import SwiftUI

@MainActor
struct ChatMessageReactions: View {
    let viewModel: OpenClawChatViewModel
    let message: OpenClawChatMessage

    var body: some View {
        if let messageID = self.message.transcriptMessageID,
           !self.viewModel.messageReactions(for: self.message).isEmpty || self.viewModel
               .reactionError(for: self.message) != nil
        {
            VStack(alignment: self.message.role == "user" ? .trailing : .leading, spacing: 4) {
                if !self.viewModel.messageReactions(for: self.message).isEmpty {
                    ViewThatFits(in: .horizontal) {
                        self.chips
                        ScrollView(.horizontal) { self.chips }
                            .scrollIndicators(.hidden)
                    }
                }
                if let error = self.viewModel.reactionError(for: self.message) {
                    Text(error)
                        .font(OpenClawChatTypography.caption)
                        .foregroundStyle(OpenClawChatTheme.danger)
                        .accessibilityIdentifier("chat-reaction-error")
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("chat-message-reactions-\(messageID)")
        }
    }

    private var chips: some View {
        HStack(spacing: 6) {
            ForEach(self.viewModel.messageReactions(for: self.message), id: \.emoji) { reaction in
                let selected = reaction.identities.contains { $0.id == self.viewModel.viewerReactionUserID }
                Group {
                    if self.viewModel.canReact(to: self.message) {
                        Button {
                            Task {
                                await self.viewModel.toggleMessageReaction(message: self.message, emoji: reaction.emoji)
                            }
                        } label: {
                            self.chip(reaction, selected: selected)
                        }
                        .buttonStyle(.plain)
                        .disabled(self.viewModel.isReactionPending(for: self.message, emoji: reaction.emoji))
                    } else {
                        self.chip(reaction, selected: selected)
                    }
                }
                .accessibilityLabel(self.reactorsLabel(reaction))
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityIdentifier("chat-reaction-\(reaction.emoji)")
            }
        }
    }

    private func chip(_ reaction: OpenClawChatReactionSummary, selected: Bool) -> some View {
        HStack(spacing: 4) {
            Text(verbatim: reaction.emoji).font(OpenClawChatTypography.body)
            Text(reaction.count, format: .number).font(OpenClawChatTypography.captionSemiBold)
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .foregroundStyle(selected ? OpenClawChatTheme.accent : Color.primary)
        .background(selected ? OpenClawChatTheme.accent.opacity(0.14) : Color.secondary.opacity(0.1), in: Capsule())
        .overlay(Capsule().strokeBorder(selected ? OpenClawChatTheme.accent.opacity(0.6) : Color.clear))
        .accessibilityElement(children: .ignore)
    }

    private func reactorsLabel(_ reaction: OpenClawChatReactionSummary) -> String {
        ChatReactionNames.label(reaction, viewerID: self.viewModel.viewerReactionUserID)
    }
}

#if os(iOS)
/// A message's reactions as one pill: the three most used faces, then how many people reacted once
/// more than one person did. The faces rank like the web tab
/// (ui/src/pages/chat/components/chat-message-reaction-chips-view.tsx); the number counts people,
/// never emoji, so one person with two emoji shows no number.
struct ChatReactionSummary: Equatable {
    static let faceLimit = 3

    let faces: [String]
    /// Each person once across emoji. Capped identity lists still contribute their unnamed reactors.
    let people: Int

    init?(_ reactions: [OpenClawChatReactionSummary]) {
        guard !reactions.isEmpty else { return nil }
        // Ties keep arrival order, so the faces do not reshuffle when counts match.
        let ranked = reactions.enumerated()
            .sorted {
                $0.element.count != $1.element.count ? $0.element.count > $1.element.count : $0.offset < $1.offset
            }
        self.faces = ranked.prefix(Self.faceLimit).map(\.element.emoji)
        var peopleIDs = Set<String>()
        var peopleFloor = 0
        for reaction in reactions {
            var knownAgents = 0
            for identity in reaction.identities {
                if identity.id.hasPrefix("agent:") {
                    knownAgents += 1
                } else {
                    peopleIDs.insert(identity.id)
                }
            }
            peopleFloor = max(peopleFloor, reaction.count - knownAgents)
        }
        self.people = max(peopleIDs.count, peopleFloor)
    }
}

/// The reactions pill on both sides of the transcript: anchored on the user bubble's corner, and
/// leading the row under an agent reply. Tapping it opens the picker, which lists who reacted with
/// what and toggles your own reactions.
@MainActor
struct ChatReactionPill: View {
    let viewModel: OpenClawChatViewModel
    let message: OpenClawChatMessage
    var alignsWithReply = false
    let openPicker: () -> Void

    var body: some View {
        self.content
    }

    var content: ChatReactionPillContent? {
        guard let messageID = self.message.transcriptMessageID,
              let pill = self.viewModel.reactionPill(for: self.message),
              let summary = ChatReactionSummary(pill.reactions)
        else { return nil }
        return ChatReactionPillContent(
            summary: summary,
            messageID: messageID,
            canReact: pill.canReact,
            accessibilityLabel: pill.reactions
                .map { ChatReactionNames.label($0, viewerID: self.viewModel.viewerReactionUserID) }
                .joined(separator: "; "),
            alignsWithReply: self.alignsWithReply,
            openPicker: self.openPicker)
    }
}

struct ChatReactionPillContent: View {
    let summary: ChatReactionSummary
    let messageID: String
    let canReact: Bool
    let accessibilityLabel: String
    let alignsWithReply: Bool
    let openPicker: () -> Void

    var body: some View {
        Group {
            if self.canReact {
                Button(action: self.openPicker) { ChatReactionPillLabel(summary: self.summary) }
                    .buttonStyle(.plain)
            } else {
                ChatReactionPillLabel(summary: self.summary)
                    .accessibilityElement(children: .ignore)
            }
        }
        .accessibilityLabel(self.accessibilityLabel)
        .accessibilityIdentifier("chat-message-reactions-\(self.messageID)")
        .padding(.leading, self.alignsWithReply ? -ChatReactionPillLabel.ring : 0)
    }
}

/// One height for single and grouped reactions. On a user bubble the pill takes
/// the bubble's own fill, and the canvas ring keeps it from melting into the bubble's edge; on the
/// agent side the ring disappears into the canvas.
struct ChatReactionPillLabel: View {
    static let ring: CGFloat = 2

    let summary: ChatReactionSummary
    @ScaledMetric(relativeTo: .footnote) private var height: CGFloat = 24
    @Environment(\.openClawReactionPillOnUserBubble) private var onUserBubble
    @Environment(\.openClawChatUserAccent) private var userAccent
    /// Another person's message: the pill takes their bubble color, as yours takes yours.
    @Environment(\.openClawChatPeer) private var peer
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        HStack(spacing: 2) {
            ForEach(self.summary.faces, id: \.self) { face in
                Text(verbatim: face)
                    .font(OpenClawChatTypography.reactionEmoji)
            }
            if self.summary.people > 1 {
                Text(self.summary.people, format: .number.notation(.compactName))
                    .font(OpenClawChatTypography.reactionCount)
                    .monospacedDigit()
                    .foregroundStyle(OpenClawChatTheme.muted)
                    .padding(.horizontal, 1)
            }
        }
        .lineLimit(1)
        .padding(.horizontal, self.horizontalPadding)
        .frame(minWidth: self.onUserBubble ? self.height + 6 : self.height, minHeight: self.height)
        .background(self.fill, in: Capsule())
        .padding(Self.ring)
        .background { OpenClawChatTheme.background.clipShape(Capsule()) }
        .contentShape(Capsule())
        // A flexible frame takes the width it is offered; the pill never takes less than its faces.
        .fixedSize()
    }

    /// A number or several faces need room inside the capsule; one bare face sits in it.
    private var horizontalPadding: CGFloat {
        if self.summary.people > 1 { return 7 }
        if self.onUserBubble { return 6 }
        return self.summary.faces.count > 1 ? 5 : 0
    }

    /// Agent replies have no bubble, so their pill keeps the quiet card fill.
    private var fill: AnyShapeStyle {
        guard self.onUserBubble else { return OpenClawChatTheme.subtleCard }
        return AnyShapeStyle(OpenClawChatTheme.userBubbleSurface(
            in: self.colorScheme, accent: self.userAccent, author: self.peer))
    }
}

extension EnvironmentValues {
    /// Set by the user bubble for the reactions pill it anchors.
    @Entry var openClawReactionPillOnUserBubble = false
}
#endif

enum ChatReactionNames {
    static func label(_ reaction: OpenClawChatReactionSummary, viewerID: String?) -> String {
        var names: [String] = []
        if let viewerID, reaction.identities.contains(where: { $0.id == viewerID }) {
            names.append(String(localized: "You"))
        }
        for identity in reaction.identities where identity.id != viewerID {
            names.append(identity.label ?? identity.id)
            if names.count == 3 { break }
        }
        if reaction.count > reaction.identities.count {
            if names.isEmpty {
                return String.localizedStringWithFormat(
                    String(localized: "Reactions with %@: %lld"), reaction.emoji, reaction.count)
            }
            return String.localizedStringWithFormat(
                String(localized: "Reactions with %@: %lld. Includes %@"),
                reaction.emoji,
                reaction.count,
                names.formatted(.list(type: .and)))
        }
        let shown = names.joined(separator: ", ")
        let label = reaction.identities.count > 3
            ? String(format: String(localized: "%@ and %lld others"), shown, reaction.identities.count - 3)
            : shown
        return String(format: String(localized: "%@ reacted with %@"), label, reaction.emoji)
    }
}

struct ChatReactionChoices: View {
    let viewModel: OpenClawChatViewModel
    let message: OpenClawChatMessage
    var compact = false
    var choices = OpenClawChatReactionEmoji.quick
    let apply: (String) -> Void

    var body: some View {
        let reactions = self.viewModel.messageReactions(for: self.message)
        ForEach(self.choices, id: \.self) { emoji in
            let selected = reactions.contains { reaction in
                reaction.emoji == emoji && reaction.identities.contains { $0.id == self.viewModel.viewerReactionUserID }
            }
            Button { self.apply(emoji) } label: {
                Text(verbatim: emoji)
                    .font(OpenClawChatTypography.body(
                        size: self.compact ? 24 : 26,
                        weight: .regular,
                        relativeTo: .title2))
                    .lineLimit(1)
                    .minimumScaleFactor(0.65)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .background {
                        if selected || !self.compact {
                            RoundedRectangle(cornerRadius: self.compact ? 22 : 12)
                                .fill(selected ? OpenClawChatTheme.accent.opacity(0.16) : OpenClawChatTheme.muted
                                    .opacity(0.08))
                        }
                    }
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(self.viewModel.isReactionPending(for: self.message, emoji: emoji))
            .accessibilityLabel(emoji)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityIdentifier("chat-reaction-choice-\(emoji)")
        }
    }
}

#if os(macOS)
@MainActor
struct ChatMessageReactionAction: View {
    let viewModel: OpenClawChatViewModel
    let message: OpenClawChatMessage
    let openPicker: () -> Void

    var body: some View {
        if self.viewModel.canReact(to: self.message) {
            Button(action: self.openPicker) {
                Label("Add Reaction", systemImage: "face.smiling")
                    .font(OpenClawChatTypography.body)
            }
            .accessibilityIdentifier("chat-add-reaction")
        }
    }
}

#endif

struct ChatReactionPickerRequest: Identifiable {
    let message: OpenClawChatMessage
    var id: UUID {
        self.message.id
    }
}

@MainActor
struct ChatMessageReactionPicker: View {
    let viewModel: OpenClawChatViewModel
    let message: OpenClawChatMessage
    @Environment(\.dismiss) private var dismiss
    @State private var invalid = false
    #if os(iOS)
    @State private var emojiMode = UITextInputMode.activeInputModes.first { $0.primaryLanguage == "emoji" }
    @State private var didChoose = false
    @Environment(\.dynamicTypeSize) private var typeSize
    #else
    @State private var showsCustom = false
    @State private var emoji = ""
    @FocusState private var customFocused: Bool
    #endif

    var body: some View {
        NavigationStack {
            self.choices
                .navigationTitle("Add Reaction")
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button { self.dismiss() } label: {
                            Text("Cancel").font(OpenClawChatTypography.body)
                        }
                    }
                    #if os(iOS)
                    ToolbarItem(placement: .topBarTrailing) {
                        if self.emojiMode != nil {
                            Button { self.emojiMode = nil } label: {
                                Image(systemName: "square.grid.3x3")
                            }
                            .accessibilityLabel(Text("More…"))
                            .accessibilityIdentifier("chat-reaction-grid")
                        } else {
                            PasteButton(payloadType: String.self) { values in
                                self.applyCustom(values.count == 1 ? values[0] : "")
                            }
                            .labelStyle(.iconOnly)
                        }
                    }
                    #endif
                }
                .disabled(!self.viewModel.canReact(to: self.message))
        }
        .presentationDetents([self.detent])
        .accessibilityIdentifier("chat-reaction-picker")
        .onChange(of: self.viewModel.reactionContextID) { _, _ in self.dismiss() }
        .onChange(of: self.viewModel.sessionKey) { _, _ in self.dismiss() }
        .onChange(of: self.viewModel.sessionId) { _, _ in self.dismiss() }
        .onChange(of: self.viewModel.canReact(to: self.message)) { _, allowed in
            if !allowed { self.dismiss() }
        }
    }

    @ViewBuilder private var choices: some View {
        #if os(iOS)
        self.iosChoices
            .navigationBarTitleDisplayMode(.inline)
            .alert(String(localized: "Enter one emoji."), isPresented: self.$invalid) {}
        #else
        VStack(spacing: 20) {
            HStack(spacing: 6) {
                ChatReactionChoices(viewModel: self.viewModel, message: self.message, apply: self.apply)
            }
            if self.showsCustom {
                self.customInput
            } else {
                Button {
                    self.showsCustom = true
                    self.customFocused = true
                } label: {
                    Text("More…").font(OpenClawChatTypography.body)
                }
                .accessibilityIdentifier("chat-reaction-more")
            }
            Spacer(minLength: 0)
        }
        .padding(20)
        #endif
    }

    private var detent: PresentationDetent {
        #if os(iOS)
        guard self.emojiMode != nil else { return .medium }
        return .height((self.typeSize.isAccessibilitySize ? 205 : 124) + (self.current.isEmpty ? 0 : 52))
        #else
        return .height(self.showsCustom ? 300 : 220)
        #endif
    }

    #if os(iOS)
    private static let fallback = OpenClawChatReactionEmoji.quick + (
        "🔥👏🥹🙏💯✨😍😅🥳🫶🤔🙌🤣🫡😎💪🤝👌✅❌💡🎯🏆⚡️🦞💎☕️🍿🎁🎈🌈🌻💛💚💙💜🖤🤍🩷💕💔❤️‍🔥" +
            "😀😃😁😆😊😇🙂🙃😉🥰😘😋😜🤪🤓🤩🥲😏😌😔😢😭😮🥺😤😡🤯😱😳🫣🤫🤭🫠😴🤗🤌✌️🤞🤟🤙👋👊🤘✍️🫵👎👍🏽" +
            "🧠🫀⭐️☀️🌙🌊🌱🌹🐶🐱🦊🐼🦄🐝🦋🦀🐙🍀🍕🍻🎂🎊🥇🎨🎵🎬🛠️👩🏽‍💻📌⏳⚠️❓‼️🔄💤💥🪩🛸🏁").map(String.init)

    private var current: [OpenClawChatReactionSummary] {
        self.viewModel.messageReactions(for: self.message)
    }

    private var iosChoices: some View {
        let columns = self.emojiMode == nil
            ? [GridItem(.adaptive(minimum: self.typeSize.isAccessibilitySize ? 72 : 44))]
            : Array(repeating: GridItem(.flexible()), count: self.typeSize.isAccessibilitySize ? 3 : 6)
        return ScrollView {
            VStack(spacing: 8) {
                if !self.current.isEmpty { self.currentReactions }
                LazyVGrid(columns: columns) {
                    ChatReactionChoices(
                        viewModel: self.viewModel,
                        message: self.message,
                        compact: true,
                        choices: self.emojiMode == nil ? Self.fallback : OpenClawChatReactionEmoji.quick,
                        apply: self.apply)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .scrollBounceBehavior(.basedOnSize)
        .background {
            if let emojiMode {
                ReactionKeyboard(mode: emojiMode, choose: self.apply)
                    .frame(width: 0, height: 0)
                    .clipped()
                    .accessibilityHidden(true)
            }
        }
    }

    /// The message's reactions with their counts, as on the web picker. Tapping one adds or removes
    /// yours; VoiceOver reads who reacted.
    private var currentReactions: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(self.current, id: \.emoji) { reaction in
                    let selected = self.isSelected(reaction.emoji)
                    Button { self.apply(reaction.emoji) } label: {
                        HStack(spacing: 4) {
                            Text(verbatim: reaction.emoji)
                                .font(OpenClawChatTypography.body)
                            Text(reaction.count, format: .number)
                                .font(OpenClawChatTypography.footnoteSemiBold)
                                .monospacedDigit()
                                .foregroundStyle(selected ? Color.primary : OpenClawChatTheme.muted)
                        }
                        .padding(.horizontal, 12)
                        .frame(minHeight: 36)
                        .background(Color.primary.opacity(selected ? 0.12 : 0.06), in: Capsule())
                        .overlay(Capsule().strokeBorder(Color.primary.opacity(selected ? 0.3 : 0), lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(self.viewModel.isReactionPending(for: self.message, emoji: reaction.emoji))
                    .accessibilityLabel(ChatReactionNames.label(
                        reaction,
                        viewerID: self.viewModel.viewerReactionUserID))
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .accessibilityIdentifier("chat-reaction-\(reaction.emoji)")
                }
            }
        }
        .scrollIndicators(.hidden)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(String(localized: "Current reactions"))
    }

    private func isSelected(_ emoji: String) -> Bool {
        self.viewModel.messageReactions(for: self.message).contains { reaction in
            reaction.emoji == emoji && reaction.identities.contains { $0.id == self.viewModel.viewerReactionUserID }
        }
    }

    #else
    private var customInput: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                TextField(text: self.$emoji) {
                    Text("Emoji").font(OpenClawChatTypography.body)
                }
                .font(OpenClawChatTypography.body)
                .textFieldStyle(.roundedBorder)
                .focused(self.$customFocused)
                .accessibilityLabel(Text("Emoji"))
                .accessibilityIdentifier("chat-reaction-emoji-input")
                .onSubmit { self.applyCustom(self.emoji) }
                .onChange(of: self.emoji) { _, _ in self.invalid = false }
                Button { self.applyCustom(self.emoji) } label: {
                    Text("React").font(OpenClawChatTypography.body)
                }
                .disabled(self.viewModel.isReactionPending(
                    for: self.message,
                    emoji: self.emoji.trimmingCharacters(in: .whitespacesAndNewlines)))
                .accessibilityIdentifier("chat-reaction-submit")
            }
            Text(self.invalid ? String(localized: "Enter one emoji.") : String(localized: "Type or paste one emoji."))
                .font(OpenClawChatTypography.footnote)
                .foregroundStyle(self.invalid ? OpenClawChatTheme.danger : Color.secondary)
        }
    }

    #endif

    private func applyCustom(_ input: String) {
        let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard OpenClawChatReactionEmoji.isValid(value) else {
            self.invalid = true
            return
        }
        self.apply(value)
    }

    private func apply(_ emoji: String) {
        guard self.viewModel.canReact(to: self.message) else { return }
        #if os(iOS)
        guard !self.didChoose, OpenClawChatReactionEmoji.isValid(emoji),
              !self.viewModel.isReactionPending(for: self.message, emoji: emoji) else { return }
        self.didChoose = true
        #endif
        Task { await self.viewModel.toggleMessageReaction(message: self.message, emoji: emoji) }
        self.dismiss()
    }
}

#if os(iOS)
private struct ReactionKeyboard: UIViewRepresentable {
    let mode: UITextInputMode
    let choose: (String) -> Void

    func makeUIView(context: Context) -> Field {
        let field = Field()
        field.mode = self.mode
        field.tintColor = .clear
        field.addTarget(field, action: #selector(Field.changed), for: .editingChanged)
        return field
    }

    func updateUIView(_ field: Field, context: Context) {
        field.choose = self.choose
    }

    final class Field: UITextField {
        var mode: UITextInputMode?
        var choose: ((String) -> Void)?
        override var textInputMode: UITextInputMode? {
            self.mode
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if self.window != nil { self.becomeFirstResponder() }
        }

        @objc func changed() {
            guard self.markedTextRange == nil, let value = self.text else { return }
            self.text = nil
            self.choose?(value)
        }
    }
}
#endif
