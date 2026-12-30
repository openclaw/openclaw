import SwiftUI

/// Messages waiting for their turn, oldest first. They wait above the composer and join the transcript only when
/// the reply ahead of them ends, so they never land in the middle of it.
struct ChatMessageQueue: Equatable {
    /// Still waiting: shown above the composer, not in the transcript.
    private(set) var held: [OpenClawChatMessage] = []
    /// Left the queue for the transcript and not yet confirmed by history.
    private(set) var released: Set<UUID> = []

    static let empty = ChatMessageQueue()

    init() {}

    init(released: Set<UUID>) {
        self.released = released
    }

    /// `waiting` is in transcript order. Offline, or while another reply runs, every message waits. Once the reply
    /// ahead ends, the oldest one is the next turn and the rest keep waiting behind it. A message that has not
    /// started leaving the device (`unsent`) waits even then, so a reconnect alone never moves it.
    init(waiting: [OpenClawChatMessage], offline: Bool, replyAhead: Bool, unsent: Set<UUID> = []) {
        guard !offline, !replyAhead, let next = waiting.first, !unsent.contains(next.id) else {
            self.held = waiting
            return
        }
        self.held = Array(waiting.dropFirst())
        self.released = [next.id]
    }

    mutating func release(_ messageIDs: Set<UUID>) {
        self.released.formUnion(messageIDs)
    }

    func holds(_ messageID: UUID) -> Bool {
        self.held.contains { $0.id == messageID }
    }

    /// The transcript without the waiting messages. A message that left the queue follows the reply it waited
    /// for, even where that reply landed after it in the local list, and stays ahead of its own run's rows. It never
    /// moves past a later message from the person: that order is the Gateway's.
    func transcript(_ messages: [OpenClawChatMessage]) -> [OpenClawChatMessage] {
        guard !self.held.isEmpty || !self.released.isEmpty else { return messages }
        let held = Set(self.held.map(\.id))
        var rows: [OpenClawChatMessage] = []
        rows.reserveCapacity(messages.count)
        var moving: [OpenClawChatMessage] = []
        for message in messages where !held.contains(message.id) {
            if self.released.contains(message.id) {
                moving.append(message)
                continue
            }
            if let run = message.workRunID, let index = moving.firstIndex(where: { $0.workRunID == run }) {
                rows.append(contentsOf: moving[...index])
                moving.removeFirst(index + 1)
            } else if message.role.lowercased() == "user" {
                rows.append(contentsOf: moving)
                moving.removeAll()
            }
            rows.append(message)
        }
        return rows + moving
    }
}

extension OpenClawChatViewModel {
    /// The open chat's queue: sends held behind a running reply or a closed connection. A message on its way behind
    /// another one still on its way waits for that one's turn, whatever its own delivery state, since a reconnect
    /// can deliver both before the first reply starts.
    var messageQueue: ChatMessageQueue {
        var waiting = Set<UUID>()
        var unsent = Set<UUID>()
        if let id = self.optimisticSendMessageID, self.optimisticSendWaitsForReply {
            waiting.insert(id)
            unsent.insert(id)
        }
        let inFlight = self.messages.filter { message in
            message.steerTargetRunID == nil && self.outboxStatesByMessageID[message.id].map { !$0.isFailed } ?? false
        }
        let startsAtOnce = Set(inFlight.filter { message in
            let mode = self.queueMode(of: message.id)
            return mode == "interrupt" || mode == "steer" &&
                self.outboxSendContextByMessageID[message.id]?.waitsForReply != true && message.workRunID.map {
                    self.sendWaitsForReply(runID: $0, queueMode: .steer)
                } != true
        }.map(\.id))
        // The one this device is answering is in the transcript, above its answer; the later ones wait for it.
        let answeredHere = self.onDeviceAnsweringMessageID
        for message in inFlight where message.id != answeredHere {
            let state = self.outboxStatesByMessageID[message.id]
            let context = self.outboxSendContextByMessageID[message.id]
            let dispatched = self.outboxCommandIDsByMessageID[message.id]
                .map(self.outboxDispatchedCommandIDs.contains) ?? false
            let hadToWait = context?.waitsForReply == true || !self.healthOK
            if hadToWait, state == .queued || state == .sending && !dispatched {
                unsent.insert(message.id)
                waiting.insert(message.id)
                continue
            }
            if let run = message.workRunID, self.gatewayHeldInputRunIDs.contains(run) {
                waiting.insert(message.id)
                continue
            }
            if !startsAtOnce.contains(message.id), context?.waitsForReply == true || message.workRunID.map({
                self.sendWaitsForReply(runID: $0, queueMode: context?.mode)
            }) == true {
                waiting.insert(message.id)
            }
        }
        let gatewayHoldsOldest = inFlight.first?.workRunID.map(self.gatewayHeldInputRunIDs.contains) == true
        let earlierOnItsWay = gatewayHoldsOldest || inFlight.count > 1 && !waiting.contains(inFlight[0].id)
        waiting.formUnion(inFlight.dropFirst().map(\.id).filter { !startsAtOnce.contains($0) && $0 != answeredHere })
        guard !waiting.isEmpty else { return .empty }
        let started = waiting.intersection(inFlight.filter { $0.workRunID.map(self.runStarted) == true }.map(\.id))
        waiting.subtract(started)
        let rows = self.messages.filter { waiting.contains($0.id) }
        var queue = ChatMessageQueue(
            waiting: rows,
            offline: !self.healthOK,
            replyAhead: earlierOnItsWay || self.hasReplyAhead(of: rows),
            unsent: unsent)
        queue.release(started)
        return queue
    }

    private func queueMode(of messageID: UUID) -> String? {
        let mode = self.outboxSendContextByMessageID[messageID]?.mode ??
            (self.optimisticSendMessageID == messageID ? self.optimisticSendQueueMode : nil)
        return mode?.rawValue ?? self.activeSessionEntry()?.effectiveQueueMode
    }

    func isSteering(_ message: OpenClawChatMessage) -> Bool {
        self.healthOK && self.queueMode(of: message.id) == "steer" &&
            message.workRunID.map(self.gatewayHeldInputRunIDs.contains) != true &&
            message.workRunID.map { self.sendWaitsForReply(runID: $0, queueMode: .steer) } != false
    }

    /// A run other than the queued messages' own, or session activity whose run is not named yet.
    private func hasReplyAhead(of queued: [OpenClawChatMessage]) -> Bool {
        self.awaitsPromisedResult || self.hasRunActivity(besides: queued)
    }

    private func hasRunActivity(besides queued: [OpenClawChatMessage]) -> Bool {
        let live = self.liveLocalRunIDs.union(self.liveAdvertisedRunIDs)
        let queuedRuns = Set(queued.compactMap(\.workRunID))
        return !live.subtracting(queuedRuns).isEmpty || live.isEmpty && self.hasPendingRunActivity
    }

    var awaitsPromisedResult: Bool {
        self.activeSessionEntry()?.awaitsPromisedResult == true
    }

    var hasOnlyHeldRuns: Bool {
        guard self.optimisticSendMessageID != nil || !self.outboxStatesByMessageID.isEmpty,
              self.awaitsPromisedResult
        else { return false }
        let held = self.messageQueue.held
        return !held.isEmpty && !self.hasRunActivity(besides: held)
    }
}

#if os(iOS)
enum ChatQueuedMessagesMetrics {
    /// Room between the queue and whatever sits above the composer below it.
    static let bottomGap: CGFloat = 8
    /// The bubble behind the front one when more than one message waits: how far it shows above it and how much
    /// narrower it is.
    static let stackPeek: CGFloat = 5
    static let stackInset: CGFloat = 10
    static let thumbnailSide: CGFloat = 44
    static let listWidth: CGFloat = 300
    static let listMaxHeight: CGFloat = 360
}

/// The queue above the composer. One waiting message shows as itself, dimmed as it was in the transcript; more
/// show as one stacked bubble that opens all of them.
struct ChatQueuedMessagesStrip: View {
    let viewModel: OpenClawChatViewModel
    let agentName: String?
    let onEdit: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showsList = false

    var body: some View {
        let held = self.viewModel.messageQueue.held
        VStack(alignment: .trailing, spacing: ChatUIConstants.userFooterSpacing) {
            if let newest = held.last {
                self.front(newest, count: held.count)
                    .transition(Self.entrance(reduceMotion: self.reduceMotion))
                HStack(spacing: 0) {
                    Text(Self.caption(count: held.count, steering: self.viewModel.isSteering(newest)))
                        .foregroundStyle(.secondary)
                        .contentTransition(self.reduceMotion ? .opacity : .numericText(countsDown: false))
                        .accessibilityHidden(true)
                    if held.count == 1 {
                        ChatOnDeviceQueuedLine(
                            viewModel: self.viewModel,
                            messageID: newest.id,
                            agentName: self.agentName,
                            followsCaption: true)
                    }
                }
                .font(OpenClawChatTypography.caption2)
                .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.bottom, held.isEmpty ? 0 : ChatQueuedMessagesMetrics.bottomGap)
        .animation(Self.animation(reduceMotion: self.reduceMotion), value: held.map(\.id))
        .onChange(of: held.count < 2) { _, single in
            if single { self.showsList = false }
        }
        .onChange(of: self.viewModel.sessionKey) { _, _ in self.showsList = false }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-queued-messages")
    }

    @ViewBuilder
    private func front(_ newest: OpenClawChatMessage, count: Int) -> some View {
        if count == 1 {
            ChatQueuedBubble(message: newest, lineLimit: 3)
                .modifier(ChatQueuedMessageMenu(
                    viewModel: self.viewModel,
                    messageID: newest.id,
                    onAnswer: {},
                    onEdit: self.onEdit))
                .accessibilityElement(children: .combine)
                .accessibilityLabel(Text(Self.caption(count: 1, steering: self.viewModel.isSteering(newest))) +
                    Text(verbatim: ", ") + Text(Self.spokenText(newest)))
        } else {
            Button {
                self.showsList = true
            } label: {
                ChatQueuedBubble(message: newest, lineLimit: 1, stacked: true)
            }
            .buttonStyle(ChatQueuedStackButtonStyle())
            .accessibilityLabel(Text(Self.caption(count: count)))
            .accessibilityHint(Text("Shows the queued messages."))
            .popover(isPresented: self.$showsList, arrowEdge: .bottom) {
                ChatQueuedMessagesList(
                    viewModel: self.viewModel,
                    agentName: self.agentName,
                    onAnswer: { self.showsList = false },
                    onEdit: {
                        self.showsList = false
                        self.onEdit()
                    })
                    .presentationCompactAdaptation(.popover)
            }
        }
    }

    /// What VoiceOver reads for a waiting message: its text, or what it carries when it has none.
    static func spokenText(_ message: OpenClawChatMessage) -> String {
        let text = ChatQueuedBubble.text(message)
        return text.isEmpty ? ChatQueuedBubble.attachmentSummary(message) : text
    }

    static func caption(count: Int, steering: Bool = false) -> String {
        count == 1 ? steering ? String(localized: "Steering…") : String(localized: "Queued")
            : String(format: String(localized: "%lld queued"), Int64(count))
    }

    /// A message rises a little out of the composer and fades in; Reduce Motion keeps only the fade.
    static func entrance(reduceMotion: Bool) -> AnyTransition {
        guard !reduceMotion else { return .opacity }
        return .asymmetric(
            insertion: .opacity
                .combined(with: .scale(scale: 0.96, anchor: .bottomTrailing))
                .combined(with: .offset(y: 6)),
            removal: .opacity.combined(with: .scale(scale: 0.98, anchor: .topTrailing)))
    }

    static func animation(reduceMotion: Bool) -> Animation {
        reduceMotion ? .easeInOut(duration: 0.2) : .smooth(duration: 0.35)
    }
}

/// A waiting message drawn as its user bubble, dimmed, with its photos as small tiles above it. Stacked, a second
/// bubble shows behind it to say more are waiting, so a photo-only message keeps a bubble there. Each piece dims
/// over the chat canvas, not over whatever scrolls behind the composer, so it looks as it did in the transcript.
struct ChatQueuedBubble: View {
    let message: OpenClawChatMessage
    let lineLimit: Int
    var stacked = false
    /// Defaults to the user bubble's measure on the chat column.
    var maxWidth: CGFloat?
    @Environment(\.openClawChatColumn) private var column

    var body: some View {
        let text = Self.text(self.message)
        let photos = Self.photos(self.message)
        VStack(alignment: .trailing, spacing: ChatUIConstants.userMediaToTextSpacing) {
            if !photos.isEmpty {
                HStack(spacing: ChatColumnLayout.userImageTileGap) {
                    ForEach(photos.indices, id: \.self) { index in
                        ChatQueuedThumbnail(data: photos[index])
                    }
                }
            }
            if !text.isEmpty || photos.isEmpty || self.stacked {
                self.bubble(text.isEmpty ? Self.attachmentSummary(self.message) : text)
            }
        }
        .frame(maxWidth: self.maxWidth ?? self.column.bubbleAndMediaMaxWidth, alignment: .trailing)
    }

    private func bubble(_ text: String) -> some View {
        let shape = ChatBubbleShape(cornerRadius: ChatUIConstants.bubbleCorner)
        return Text(verbatim: text)
            .font(OpenClawChatTypography.transcriptBody)
            .foregroundStyle(OpenClawChatTheme.assistantText)
            .lineLimit(self.lineLimit)
            .multilineTextAlignment(.leading)
            .padding(EdgeInsets(top: 10, leading: 14, bottom: 10, trailing: 14))
            .background { ChatUserBubbleSurface() }
            .clipShape(shape)
            .modifier(ChatQueuedDim(shape: shape))
            .background(alignment: .top) {
                if self.stacked {
                    ChatUserBubbleSurface()
                        .clipShape(shape)
                        .opacity(0.7)
                        .modifier(ChatQueuedDim(shape: shape))
                        .padding(.horizontal, ChatQueuedMessagesMetrics.stackInset)
                        .offset(y: -ChatQueuedMessagesMetrics.stackPeek)
                        .transition(.opacity.combined(with: .offset(y: ChatQueuedMessagesMetrics.stackPeek)))
                }
            }
            .padding(.top, self.stacked ? ChatQueuedMessagesMetrics.stackPeek : 0)
            .contentShape(.contextMenuPreview, shape)
            .contentTransition(.opacity)
    }

    /// What the person wrote. An attachment-only send from an older build carries a wire fallback instead.
    static func text(_ message: OpenClawChatMessage) -> String {
        let text = ChatMessageVisibleText.visibleText(in: message).trimmingCharacters(in: .whitespacesAndNewlines)
        return OpenClawChatViewModel.isLegacyAttachmentOnlyText(text, in: message) ? "" : text
    }

    /// The first three photos the phone still holds.
    static func photos(_ message: OpenClawChatMessage) -> [Data] {
        Array(message.content.compactMap(\.localImageData).prefix(3))
    }

    /// A message with only files or voice notes still needs a line to show.
    static func attachmentSummary(_ message: OpenClawChatMessage) -> String {
        message.content.filter(\.isInlineAttachment).count == 1
            ? String(localized: "Attachment") : String(localized: "Attachments")
    }
}

/// Dims a queued piece the way a pending message dims in the transcript: over the chat canvas, so the transcript
/// scrolling behind the composer never shows through it.
private struct ChatQueuedDim<S: Shape>: ViewModifier {
    let shape: S

    func body(content: Content) -> some View {
        content
            .compositingGroup()
            .opacity(ChatUIConstants.pendingOpacity)
            .background { OpenClawChatTheme.background.clipShape(self.shape) }
    }
}

/// A photo tile decoded off the main thread at the size it shows.
private struct ChatQueuedThumbnail: View {
    let data: Data
    @State private var image: OpenClawPlatformImage?

    var body: some View {
        let side = ChatQueuedMessagesMetrics.thumbnailSide
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        shape
            .fill(.quaternary)
            .overlay {
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                        .transition(.opacity)
                }
            }
            .frame(width: side, height: side)
            .clipShape(shape)
            .modifier(ChatQueuedDim(shape: shape))
            .accessibilityHidden(true)
            .task(id: self.data) {
                let data = self.data
                let image = await Task.detached(priority: .userInitiated) {
                    ChatMediaImageDecoder.decodeComposerPreview(data)
                }.value
                guard !Task.isCancelled else { return }
                self.image = image
            }
    }
}

/// The floating list a stacked queue opens: every waiting message, oldest first, each with its own menu.
struct ChatQueuedMessagesList: View {
    private static let padding: CGFloat = 14
    private static let bubbleWidth = ChatQueuedMessagesMetrics.listWidth - 2 * padding

    let viewModel: OpenClawChatViewModel
    let agentName: String?
    /// The answer is written in the transcript, behind this list.
    let onAnswer: () -> Void
    let onEdit: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// The rows below a leaving one move up into place; Reduce Motion puts them there without moving.
    static func layoutAnimation(reduceMotion: Bool) -> Animation? {
        reduceMotion ? nil : .smooth(duration: 0.3)
    }

    var body: some View {
        let held = self.viewModel.messageQueue.held
        VStack(alignment: .leading, spacing: 10) {
            Text(ChatQueuedMessagesStrip.caption(count: held.count))
                .font(OpenClawChatTypography.caption)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 4)
                .accessibilityAddTraits(.isHeader)
            ScrollView {
                VStack(alignment: .trailing, spacing: 8) {
                    ForEach(held) { message in
                        VStack(alignment: .trailing, spacing: ChatUIConstants.userFooterSpacing) {
                            ChatQueuedBubble(message: message, lineLimit: 6, maxWidth: Self.bubbleWidth)
                                .modifier(ChatQueuedMessageMenu(
                                    viewModel: self.viewModel,
                                    messageID: message.id,
                                    onAnswer: self.onAnswer,
                                    onEdit: self.onEdit))
                                .accessibilityElement(children: .combine)
                                .accessibilityLabel(Text(ChatQueuedMessagesStrip.spokenText(message)))
                            ChatOnDeviceQueuedLine(
                                viewModel: self.viewModel,
                                messageID: message.id,
                                agentName: self.agentName,
                                onAnswer: self.onAnswer)
                                .font(OpenClawChatTypography.caption2)
                        }
                        .transition(.opacity)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .trailing)
            }
            .scrollBounceBehavior(.basedOnSize)
            .defaultScrollAnchor(.bottom)
        }
        .padding(Self.padding)
        .frame(idealWidth: ChatQueuedMessagesMetrics.listWidth, maxHeight: ChatQueuedMessagesMetrics.listMaxHeight)
        .animation(Self.layoutAnimation(reduceMotion: self.reduceMotion), value: held.map(\.id))
        .accessibilityIdentifier("chat-queued-messages-list")
    }
}

/// The long-press menu the message had in the transcript: Edit and Delete while it is still on the device. A message
/// the Gateway already holds can only be deleted, through the Gateway.
private struct ChatQueuedMessageMenu: ViewModifier {
    let viewModel: OpenClawChatViewModel
    let messageID: UUID
    let onAnswer: () -> Void
    let onEdit: () -> Void

    func body(content: Content) -> some View {
        if self.viewModel.canWithdrawQueuedMessage(self.messageID) {
            content.chatActionContextMenu {
                Button(role: .destructive) {
                    self.viewModel.withdrawQueuedMessage(self.messageID)
                } label: {
                    chatActionLabel("Delete", systemImage: "trash")
                }
            }
        } else if let state = self.viewModel.outboxState(for: self.messageID) {
            content.chatActionContextMenu {
                if let answer = self.viewModel.answerOnDeviceAction(self.messageID) {
                    Button {
                        answer.start()
                        self.onAnswer()
                    } label: {
                        chatActionLabel(Text(verbatim: answer.title), systemImage: ChatOnDeviceSymbol.name)
                    }
                }
                ChatOutboxMessageActions(
                    viewModel: self.viewModel,
                    messageID: self.messageID,
                    state: state,
                    onEdit: self.onEdit)
            }
        } else {
            content
        }
    }
}

/// The stacked bubble dips slightly while pressed, like a bubble does when held.
private struct ChatQueuedStackButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.97 : 1, anchor: .bottomTrailing)
            .animation(.smooth(duration: 0.15), value: configuration.isPressed)
    }
}
#endif
