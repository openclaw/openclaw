import Foundation
import SwiftUI
import Testing
#if os(iOS)
import OpenClawProtocol
import UIKit
#endif
@testable import OpenClawChatUI

struct ChatAssistantListCellTests {
    #if os(iOS)
    @MainActor
    @Observable
    final class Navigation {
        var command = ChatScrollCommand()
    }

    @MainActor
    @Test func `a long chat opens at the end and can reveal an offscreen original while waiting`() async throws {
        let rows = (0..<100).map { index in
            ChatTranscriptRow.message(testChatText(
                role: index == 50 ? "user" : "assistant",
                text: "Message \(index)", at: Double(index), runID: "run-\(index)"))
        }
        let groups = ChatAssistantRunGroup.build(rows, liveRunID: nil, hasLiveContent: false, searchActive: false)
        let cells = ChatAssistantListCell.cells(groups[...])
        let follow = ChatScrollFollowState()
        let reading = follow.readingPosition
        let history = ChatAssistantListCell.History()
        let target = OpenClawChatSessionTarget(sessionKey: "main", agentID: "main")
        @Bindable var navigation = Navigation()
        var rendered = Set<Int>()
        func transcript(waiting: Bool) -> some View {
            ChatTranscriptCollection(
                history: history,
                boundary: nil,
                status: waiting ? Text(verbatim: "Waiting") : nil,
                cells: cells,
                topInset: 0,
                revision: 1,
                generation: 1,
                target: target,
                reading: reading,
                phase: { _ in },
                geometry: { _, _, _ in },
                row: { cell in
                    rendered.insert(cell.position)
                    return Text(verbatim: "Message \(cell.position)").frame(height: 120)
                        .background(ChatReadingContentMarker())
                        .background(ChatReadingRowMarker(key: ChatReadingRowKey(cell), owner: reading, listID: cell.id))
                })
                .modifier(ChatScrollCommandModifier(
                    command: $navigation.command,
                    currentSessionTarget: { target },
                    reading: reading))
        }
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let host = UIHostingController(rootView: transcript(waiting: true))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        host.view.layoutIfNeeded()

        #expect(rendered.contains(cells.count - 1))
        #expect(!rendered.contains(cells.count / 2))
        let original = rows[50].id
        #expect(!follow.revealReplyOriginal(original))
        navigation.command.enqueue(to: original, anchor: .top, sessionTarget: target)
        let deadline = ContinuousClock.now + .seconds(3)
        while navigation.command.pending != nil, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        host.view.layoutIfNeeded()
        #expect(navigation.command.pending == nil)
        #expect(reading.isTurnRealized(original))
        host.rootView = transcript(waiting: false)
        host.view.layoutIfNeeded()
        #expect(reading.isTurnRealized(original))
    }

    struct HistoryTransport: OpenClawChatTransport {
        let messages: [AnyCodable]

        func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
            OpenClawChatHistoryPayload(
                sessionKey: sessionKey, sessionId: "reading", messages: self.messages, thinkingLevel: "off")
        }

        func sendMessage(
            sessionKey _: String,
            message _: String,
            thinking _: String,
            idempotencyKey _: String,
            attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
        {
            throw CancellationError()
        }

        func requestHealth(timeoutMs _: Int) async throws -> Bool {
            true
        }

        func events() -> AsyncStream<OpenClawChatTransportEvent> {
            AsyncStream { $0.finish() }
        }
    }

    /// Settings > Chat > Swipe up shortcut, and how often its destination opened.
    @MainActor
    @Observable
    final class EndPullSetting {
        var isOn = true
        var opened = 0
    }

    struct HostedRoot: View {
        let model: OpenClawChatViewModel
        let endPull: EndPullSetting?

        var body: some View {
            OpenClawChatView(viewModel: self.model, loadsOnAppear: false)
                .environment(\.openClawChatEndPull, self.endPull.flatMap { setting in
                    setting.isOn ? OpenClawChatEndPull(title: "Sessions") { setting.opened += 1 } : nil
                })
        }
    }

    /// The real chat view in a window, over a transport that serves `texts` as alternating turns.
    @MainActor
    final class HostedChat {
        let model: OpenClawChatViewModel
        let host: UIViewController
        let window: UIWindow
        let list: UICollectionView

        init(_ texts: [String], endPull: EndPullSetting? = nil) async throws {
            let messages = texts.enumerated().map { index, text in
                AnyCodable([
                    "role": index.isMultiple(of: 2) ? "user" : "assistant",
                    "content": [["type": "text", "text": text]],
                    "timestamp": Double(index + 1),
                ] as [String: Any])
            }
            let model = OpenClawChatViewModel(sessionKey: "main", transport: HistoryTransport(messages: messages))
            let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            let host = UIHostingController(rootView: HostedRoot(model: model, endPull: endPull))
            window.rootViewController = host
            window.isHidden = false
            model.load()
            try await #require(model.bootstrapTask).value
            #expect(model.messages.count == messages.count)
            let deadline = ContinuousClock.now + .seconds(15)
            func transcript() -> UICollectionView? {
                HostedChat.collections(in: host.view).first { $0.accessibilityIdentifier == "chat-native-transcript" }
            }
            repeat {
                host.view.layoutIfNeeded()
                try await Task.sleep(for: .milliseconds(50))
            } while transcript().map({ $0.numberOfItems(inSection: 0) < messages.count }) ?? true &&
                ContinuousClock.now < deadline
            self.model = model
            self.host = host
            self.window = window
            self.list = try #require(transcript())
        }

        static func collections(in root: UIView) -> [UICollectionView] {
            var views = [root], found: [UICollectionView] = []
            while let view = views.popLast() {
                if let list = view as? UICollectionView { found.append(list) }
                views += view.subviews
            }
            return found
        }

        var collections: [UICollectionView] {
            Self.collections(in: self.host.view)
        }

        /// The view's follow state, reached through a row marker's reading-position owner.
        var follow: ChatScrollFollowState? {
            var views: [UIView] = [self.list]
            while let view = views.popLast() {
                if let marker = view as? ChatReadingPosition.Marker, let follow = marker.owner?.follow { return follow }
                views += view.subviews
            }
            return nil
        }

        /// A reader's drag, reported through the collection's delegate as UIKit does.
        func drag(_ move: () -> Void) {
            self.list.delegate?.scrollViewWillBeginDragging?(self.list)
            move()
            self.list.delegate?.scrollViewDidEndDragging?(self.list, willDecelerate: false)
        }

        /// The transcript's last resting offset.
        var end: CGFloat {
            self.list.contentSize.height + self.list.adjustedContentInset.bottom - self.list.bounds.height
        }

        func dragToEnd() {
            self.drag {
                for _ in 0..<10 {
                    let list = self.list
                    let end = list.contentSize.height + list.adjustedContentInset.bottom - list.bounds.height
                    list.contentOffset.y = end
                    list.layoutIfNeeded()
                }
            }
        }

        func settle() async throws {
            for _ in 0..<3 {
                self.host.view.layoutIfNeeded()
                try await Task.sleep(for: .milliseconds(50))
            }
            self.host.view.layoutIfNeeded()
        }

        func finishReply(_ text: String) {
            self.model.messages.append(testChatText(
                role: "assistant", text: text, at: 1000, runID: "finished", phase: "final_answer"))
            self.model.markTimelineChanged()
        }

        func close() {
            self.model.detachTransport()
            self.window.isHidden = true
        }
    }

    @MainActor
    @Test func `a question arriving mid transcript keeps the reader's place`() async throws {
        let chat = try await HostedChat((0..<100).map { "Message \($0)" })
        defer { chat.close() }
        let list = chat.list
        #expect(chat.collections.map { $0.accessibilityIdentifier ?? "none" } == ["chat-native-transcript"])
        let items = list.numberOfItems(inSection: 0)
        let middle = IndexPath(item: items / 2, section: 0)
        chat.drag { list.scrollToItem(at: middle, at: .top, animated: false) }
        try await chat.settle()
        let offset = list.contentOffset.y
        #expect(list.indexPathsForVisibleItems.contains(middle))

        chat.model.upsertQuestion(QuestionRecord(
            id: "ask",
            questions: [Question(
                questionid: "choice",
                header: "Choice",
                question: "Choose",
                options: [QuestionOption(label: "One"), QuestionOption(label: "Two")])],
            agentid: "main",
            sessionkey: "main",
            createdatms: 1,
            expiresatms: 4_000_000_000_000,
            status: .pending,
            answers: nil))
        #expect(chat.model.visibleQuestionCards.count == 1)
        try await chat.settle()

        #expect(chat.collections.first { $0.accessibilityIdentifier == "chat-native-transcript" } === list)
        #expect(list.window != nil)
        #expect(list.numberOfItems(inSection: 0) == items + 1)
        #expect(abs(list.contentOffset.y - offset) < 1)
        #expect(list.indexPathsForVisibleItems.contains(middle))
    }

    @MainActor
    @Test func `the status bar takes a reader from the latest reply to the top and leaves them there`() async throws {
        let chat = try await HostedChat((0..<100).map { "Message \($0)" })
        defer { chat.close() }
        let list = chat.list
        let follow = try #require(chat.follow)
        chat.drag { list.scrollToItem(at: IndexPath(item: 50, section: 0), at: .top, animated: false) }
        try await chat.settle()
        chat.dragToEnd()
        try await chat.settle()
        #expect(follow.followTarget == .latest)

        // UIKit asks the delegate, animates to the top, then reports the end.
        #expect(list.delegate?.scrollViewShouldScrollToTop?(list) ?? true)
        list.contentOffset.y = -list.adjustedContentInset.top
        try await chat.settle()
        list.delegate?.scrollViewDidScrollToTop?(list)
        try await chat.settle()
        chat.finishReply("A newer reply")
        try await chat.settle()

        #expect(list.contentOffset.y < -list.adjustedContentInset.top + 1)
        #expect(list.indexPathsForVisibleItems.contains(IndexPath(item: 0, section: 0)))
        #expect(follow.followTarget == nil)
        #expect(follow.hasNewerContentBelow)
    }

    @MainActor
    @Test func `pulling past the end opens the shortcut only from a drag that starts there`() async throws {
        let setting = EndPullSetting()
        let chat = try await HostedChat((0..<100).map { "Message \($0)" }, endPull: setting)
        defer { chat.close() }
        let list = chat.list
        chat.dragToEnd()
        try await chat.settle()
        // UIKit reports the drag, moves the transcript past its end and bounces it back after the release.
        func pull(from start: CGFloat = 0, to overscroll: CGFloat, during: () async throws -> Void = {}) async throws {
            let end = chat.end
            list.contentOffset.y = end + start
            list.delegate?.scrollViewWillBeginDragging?(list)
            try await during()
            list.contentOffset.y = end + overscroll
            list.delegate?.scrollViewDidEndDragging?(list, willDecelerate: true)
            list.contentOffset.y = end
            list.delegate?.scrollViewDidEndDecelerating?(list)
            try await chat.settle()
        }

        NotificationCenter.default.post(name: UIResponder.keyboardWillShowNotification, object: nil)
        try await chat.settle()
        try await pull(to: 140)
        #expect(setting.opened == 0)
        NotificationCenter.default.post(name: UIResponder.keyboardWillHideNotification, object: nil)
        try await chat.settle()

        setting.isOn = false
        try await chat.settle()
        try await pull(to: 140) {
            setting.isOn = true
            try await chat.settle()
        }
        #expect(setting.opened == 0)

        try await pull(from: -300, to: 140)
        try await pull(to: 60)
        #expect(setting.opened == 0)

        try await pull(to: 140)
        #expect(setting.opened == 1)
    }

    @MainActor
    @Observable
    final class TimeReveal {
        var sliding = false
    }

    /// What `ChatTranscriptTimeReveal` asks of the scroller while the transcript slides sideways.
    struct Sliding<Content: View>: View {
        let reveal: TimeReveal
        let content: Content

        var body: some View {
            self.content.scrollIndicators(self.reveal.sliding ? .hidden : .automatic, axes: .vertical)
        }
    }

    @MainActor
    @Test func `the transcript hides its scroll thumb while the reply times slide in`() async throws {
        let rows = (0..<40).map {
            ChatTranscriptRow.message(testChatText(role: "assistant", text: "Message \($0)", at: Double($0)))
        }
        let groups = ChatAssistantRunGroup.build(rows, liveRunID: nil, hasLiveContent: false, searchActive: false)
        let reading = ChatScrollFollowState().readingPosition
        let reveal = TimeReveal()
        let host = UIHostingController(rootView: Sliding(reveal: reveal, content: ChatTranscriptCollection(
            history: ChatAssistantListCell.History(),
            boundary: nil,
            status: Text?.none,
            cells: ChatAssistantListCell.cells(groups[...]),
            topInset: 0,
            revision: 1,
            generation: 1,
            target: OpenClawChatSessionTarget(sessionKey: "main", agentID: "main"),
            reading: reading,
            phase: { _ in },
            geometry: { _, _, _ in },
            row: { cell in Text(verbatim: "Message \(cell.position)").frame(height: 120) })))
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        func settle() async throws {
            for _ in 0..<3 {
                host.view.layoutIfNeeded()
                try await Task.sleep(for: .milliseconds(50))
            }
        }
        try await settle()
        let list = try #require(HostedChat.collections(in: host.view).first)
        #expect(list.showsVerticalScrollIndicator)

        reveal.sliding = true
        try await settle()
        #expect(!list.showsVerticalScrollIndicator)
        reveal.sliding = false
        try await settle()
        #expect(list.showsVerticalScrollIndicator)
    }

    @MainActor
    @Test func `Jump to latest stays offered when a code block in view grows as its reply finishes`() async throws {
        func reply(codeLines: Int) -> String {
            let code = (1...codeLines).map { "let value\($0) = \"\(String(repeating: "wide ", count: 30))\"" }
            let after = (1...30).map { "Paragraph \($0) after the code." }
            return (["Intro.", "```swift\n\(code.joined(separator: "\n"))\n```"] + after).joined(separator: "\n\n")
        }
        let chat = try await HostedChat((0..<99).map { "Message \($0)" } + [reply(codeLines: 2)])
        defer { chat.close() }
        let list = chat.list
        let follow = try #require(chat.follow)
        func codeBlockInView() -> Bool {
            var views = list.subviews
            while let view = views.popLast() {
                if let scroller = view as? UIScrollView, scroller.contentSize.width > scroller.bounds.width + 1 {
                    let frame = scroller.convert(scroller.bounds, to: list)
                    if frame.minY >= list.bounds.minY, frame.maxY <= list.bounds.maxY { return true }
                }
                views += view.subviews
            }
            return false
        }
        chat.dragToEnd()
        try await chat.settle()
        chat.drag {
            for _ in 0..<60 where !codeBlockInView() {
                list.contentOffset.y -= list.bounds.height / 6
                list.layoutIfNeeded()
            }
        }
        try await chat.settle()
        #expect(codeBlockInView())
        #expect(follow.hasNewerContentBelow && !follow.isAtLiveEdge)

        let streamed = try #require(chat.model.messages.last)
        chat.model.messages[chat.model.messages.count - 1] = OpenClawChatMessage(
            id: streamed.id,
            role: "assistant",
            content: [.init(type: "text", text: reply(codeLines: 5))],
            timestamp: streamed.timestamp,
            transcriptRunID: streamed.transcriptRunID)
        chat.model.markTimelineChanged()
        try await chat.settle()

        #expect(codeBlockInView())
        #expect(!follow.isAtLiveEdge)
        #expect(follow.hasNewerContentBelow)
    }

    @MainActor
    @Test func `a recycled transcript cell drops the previous message before configuration`() {
        let cell = ChatTranscriptCell(frame: .zero)
        cell.contentConfiguration = UIHostingConfiguration { Text(verbatim: "Previous answer") }
        #expect(cell.contentConfiguration != nil)

        cell.prepareForReuse()

        #expect(cell.contentConfiguration == nil)
    }
    #endif

    @Test func `trimming input changes grouping without replacing surviving cells`() throws {
        let user = testChatText(role: "user", text: "Request", at: 1, runID: "run")
        let answer = testChatText(role: "assistant", text: "Answer", at: 2, runID: "run", phase: "final_answer")
        func cells(_ messages: [OpenClawChatMessage]) -> [ChatAssistantListCell] {
            ChatAssistantListCell.cells(ChatAssistantRunGroup.build(
                ChatTranscriptRow.build(from: messages),
                liveRunID: nil,
                hasLiveContent: false,
                searchActive: false)[...])
        }
        let before = try #require(cells([user, answer]).last)
        let after = try #require(cells([answer]).first)
        #expect(before.group.id != after.group.id)
        #expect(before.id == after.id)
        #expect(after.id == .row(answer.id))
    }

    @Test func `work and answer keep separate cells but join their chrome`() {
        let work = testChatText(role: "assistant", text: "Working", at: 1, runID: "run", phase: "commentary")
        let answer = testChatText(role: "assistant", text: "Answer", at: 2, runID: "run", phase: "final_answer")
        let group = ChatAssistantRunGroup(
            id: .run("run", UUID(), 0),
            runID: "run",
            parts: [.row(.message(work)), .row(.message(answer))])
        let cells = ChatAssistantListCell.cells([group][...])
        #expect(cells.count == 2)
        #expect(cells[0].id != cells[1].id)
        #expect(!cells[0].joinsAbove && cells[0].joinsBelow)
        #expect(cells[1].joinsAbove && !cells[1].joinsBelow)
    }

    @Test func `each numbered list item stays in order across cells`() {
        let pages = ChatReplySlice.split([0, 0, 35, 0, 0])
        let list = pages.filter { $0.blocks.contains(2) }
        #expect(list.count > 1)
        #expect(list.flatMap { Array($0.items ?? 0..<0) } == Array(0..<35))
        #expect(pages.filter { $0.items == nil }.flatMap { Array($0.blocks) } == [0, 1, 3, 4])
        #expect(ChatReplySlice.split([]).isEmpty)
        #expect(ChatReplySlice.split([0, 2, 0]).count == 1)
    }

    #if os(iOS)
    @MainActor
    @Test func `the first answer to a participant keeps its attribution and original together`() throws {
        func sender(_ name: String) throws -> OpenClawChatMessage {
            let json = """
            {"role":"user","content":"Hello","__openclaw":{"senderIdentity":{"type":"profile","id":"\(name)"},\
            "senderName":"\(name)"}}
            """
            return try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
        }
        let first = try sender("Alex")
        let prompt = try sender("Sam")
        let text = (1...25).map { "Paragraph \($0)" }.joined(separator: "\n\n")
        let answer = testChatText(role: "assistant", text: text, at: 1, runID: "one", phase: "final_answer")
        let next = testChatText(role: "assistant", text: text, at: 2, runID: "two", phase: "final_answer")
        let rows = [first, prompt, answer, next].map(ChatTranscriptRow.message)
        let lines = ChatReplyAttribution.lines(in: rows)
        #expect(lines[answer.presentationID] == ChatReplyLine(name: "Sam", targetID: prompt.presentationID))
        let groups = ChatAssistantRunGroup.build(rows, liveRunID: nil, hasLiveContent: false, searchActive: false)
        let cells = ChatAssistantListCell.paginate(
            ChatAssistantListCell.cells(groups[...]), cache: ChatCompletedMarkdownCache(), replyLines: lines)
        let original = try #require(cells.first { $0.id == .row(answer.id) })
        #expect(original.page == nil)
        #expect(cells.contains { $0.id == .row(next.id) && $0.page != nil })
    }

    @MainActor
    @Test func `an answer that becomes a video card never gets a raw text page`() {
        let paragraphs = (1...25).map { "Paragraph \($0)" }
        let text = (paragraphs + [#"[embed url="https://youtu.be/AbCdEfGhI_1" /]"#]).joined(separator: "\n\n")
        let answer = testChatText(role: "assistant", text: text, at: 1, runID: "one", phase: "final_answer")
        let group = ChatAssistantRunGroup(id: .run("one", UUID(), 0), runID: "one", parts: [.row(.message(answer))])
        let rows = ChatAssistantListCell.cells([group][...])
        let cells = ChatAssistantListCell.paginate(rows, cache: ChatCompletedMarkdownCache())
        #expect(cells.map(\.id) == rows.map(\.id))
        #expect(cells.first?.page == nil)
        #expect(answer.presentingYouTubeEmbeds(restoredFromCache: false).content.compactMap(\.preview).count == 1)
        #expect(answer.presentingYouTubeEmbeds(restoredFromCache: true).content == answer.content)
    }

    @MainActor
    @Test func `paragraph pages keep the formatted text and references defined later`() throws {
        let paragraphs = (1...24).map { "**Part \($0)**: résumé" }
        let text = (["[Read this][docs]"] + paragraphs + ["[docs]: https://example.com"]).joined(separator: "\n\n")
        let answer = testChatText(role: "assistant", text: text, at: 1, runID: "one", phase: "final_answer")
        let pages = try #require(ChatReplyPage.pages(answer, cache: ChatCompletedMarkdownCache()))
        #expect(pages.count == 3)
        let parts = try pages.map { page -> AttributedString in
            let block = try #require(page.snapshot.blocks[page.range].first)
            guard case let .prose(prose) = block else {
                Issue.record("Expected paragraphs")
                return AttributedString()
            }
            return prose.attributed
        }
        let link = try #require(parts[0].range(of: "Read this"))
        #expect(parts[0][link].link == URL(string: "https://example.com"))
        let bold = try #require(parts[1].range(of: "Part 1"))
        #expect(parts[1][bold].inlinePresentationIntent?.contains(.stronglyEmphasized) == true)
        let expected = ["Read this"] + (1...24).map { "Part \($0): résumé" }
        #expect(parts.map { String($0.characters) }.joined(separator: "\n\n") == expected.joined(separator: "\n\n"))
    }

    @MainActor
    @Test func `settling an answer leaves previously split rows in place`() {
        let text = (1...14).map { "Paragraph \($0)" }.joined(separator: "\n\n")
        let answer = testChatText(role: "assistant", text: text, at: 1, runID: "one", phase: "final_answer")
        let group = ChatAssistantRunGroup(
            id: .run("one", UUID(), 0), runID: "one", parts: [.row(.message(answer))])
        let old = ChatAssistantListCell.cells([group][...])
        let cache = ChatCompletedMarkdownCache()
        let previous = ChatAssistantListCell.paginate(old, cache: cache)
        #expect(previous.count == 2)
        let settled = ChatAssistantListCell.paginate(previous, cache: cache)
        #expect(settled.map(\.id) == previous.map(\.id))
        #expect(settled.map(\.position) == previous.map(\.position))
    }

    @Test func `a working tail cannot take the paragraph anchor from an arriving reply`() {
        let answer = testChatText(role: "assistant", text: "Final", at: 1, runID: "one", phase: "final_answer")
        let group = ChatAssistantRunGroup(
            id: .run("one", UUID(), 0), runID: "one", parts: [.row(.message(answer))], includesLive: true)
        var cells = ChatAssistantListCell.cells([group][...])
        let live = cells.map(ChatReadingRowKey.init)
        #expect(live == [.cell(.row(answer.id)), .answer("one")])
        ChatAssistantListCell.settleAnswer(in: &cells, run: "other")
        #expect(cells.map(ChatReadingRowKey.init) == live)
        ChatAssistantListCell.settleAnswer(in: &cells, run: "one")
        #expect(cells.map(ChatReadingRowKey.init) == [.answer("one"), .cell(.live)])
    }

    @MainActor
    @Test func `only the streamed reply stays intact while the conversation is open`() {
        let text = (1...24).map { "Paragraph \($0)" }.joined(separator: "\n\n")
        let groups = ["older", "reading"].map { run in
            let answer = testChatText(role: "assistant", text: text, at: 1, runID: run, phase: "final_answer")
            return ChatAssistantRunGroup(id: .run(run, UUID(), 0), runID: run, parts: [.row(.message(answer))])
        }
        let rows = ChatAssistantListCell.cells(groups[...])
        let cache = ChatCompletedMarkdownCache()
        let visible = ChatAssistantListCell.paginate(rows, cache: cache, keeping: "reading")
        #expect(visible.filter { $0.group.runID == "reading" }.map(\.id) == [rows[1].id])
        #expect(visible.last?.page == nil)
        #expect(visible.filter { $0.group.runID == "older" }.count == 2)
        let reopened = ChatAssistantListCell.paginate(rows, cache: cache)
        #expect(reopened.filter { $0.group.runID == "reading" }.count == 2)
    }

    @MainActor
    @Test func `one message keeps its id and one footer when split into cells`() throws {
        let text = (1...40).map { "## Heading \($0)\n\nParagraph \($0)" }.joined(separator: "\n\n")
        let answer = testChatText(role: "assistant", text: text, at: 1, runID: "run", phase: "final_answer")
        let group = ChatAssistantRunGroup(
            id: .run("run", UUID(), 0), runID: "run", parts: [.row(.message(answer))])
        let cells = ChatAssistantListCell.cells([group][...])
        let pages = ChatAssistantListCell.paginate(cells, cache: ChatCompletedMarkdownCache())
        #expect(pages.count > 1)
        #expect(pages.first?.id == cells.first?.id)
        #expect(Set(pages.map(\.id)).count == pages.count)
        #expect(pages.map(\.position) == Array(pages.indices))
        #expect(pages.filter { $0.page?.first == true }.count == 1)
        #expect(pages.filter { $0.page?.last == true }.count == 1)
        let snapshot = try #require(pages.first?.page?.snapshot)
        #expect(pages.compactMap(\.page).flatMap { Array($0.range) } == Array(snapshot.blocks.indices))
    }

    @MainActor
    @Test func `a reply with sections you can expand keeps one cell as newer answers arrive`() {
        let stops = (1...6).map { "## Stop \($0)\n\nWalk to stop \($0)." }.joined(separator: "\n\n")
        let code = (1...10).map { "let stop\($0) = \($0)" }.joined(separator: "\n")
        let replies = [
            stops + "\n\n<details>\n<summary>Directions</summary>\n\nTurn left at the river.\n\n</details>",
            stops + "\n\n```swift\n\(code)\n```",
        ]
        for text in replies {
            let reply = testChatText(role: "assistant", text: text, at: 1, runID: "reply", phase: "final_answer")
            let newer = (2...4).map {
                testChatText(role: "assistant", text: "Answer \($0)", at: Double($0), runID: "r\($0)", phase: "final_answer")
            }
            let cache = ChatCompletedMarkdownCache()
            func replyCells(_ messages: [OpenClawChatMessage]) -> [ChatAssistantListCell] {
                let groups = ChatAssistantRunGroup.build(
                    ChatTranscriptRow.build(from: messages),
                    liveRunID: nil,
                    hasLiveContent: false,
                    searchActive: false)
                return ChatAssistantListCell.paginate(ChatAssistantListCell.cells(groups[...]), cache: cache)
                    .filter { if case let .row(.message(message)) = $0.part { message.id == reply.id } else { false } }
            }
            let opened = replyCells([reply])
            let later = replyCells([reply] + newer)
            #expect(opened.map(\.id) == [.row(reply.id)])
            #expect(opened.allSatisfy { $0.page == nil })
            #expect(later.map(\.id) == opened.map(\.id))
        }
    }

    @MainActor
    @Test func `a reply that names its source stays in one cell below that source`() throws {
        let text = (1...25).map { "Paragraph \($0)" }.joined(separator: "\n\n")
        func reply(_ source: [String: Any]) throws -> OpenClawChatMessage {
            var object: [String: Any] = [
                "role": "assistant",
                "content": [["type": "text", "text": text]],
                "phase": "final_answer",
                "__openclaw": ["runId": "run"],
            ]
            object.merge(source) { $1 }
            return try JSONDecoder().decode(
                OpenClawChatMessage.self,
                from: JSONSerialization.data(withJSONObject: object))
        }
        func cells(_ message: OpenClawChatMessage) -> [ChatAssistantListCell] {
            let groups = ChatAssistantRunGroup.build(
                ChatTranscriptRow.build(from: [message]),
                liveRunID: nil,
                hasLiveContent: false,
                searchActive: false)
            return ChatAssistantListCell.paginate(
                ChatAssistantListCell.cells(groups[...]),
                cache: ChatCompletedMarkdownCache())
        }
        let key = "agent:main:cron:daily:run:today"
        let sender = ["sessionKey": key, "label": "Morning digest"]
        let scheduled = try reply([
            "senderSession": sender,
            "provenance": [
                "kind": "internal_system", "sourceTool": "cron", "jobId": "daily", "runId": "today",
                "sourceSessionKey": key,
            ],
        ])
        let direct = try reply(["openclawAutomation": ["kind": "cron", "jobId": "daily", "runId": "today"]])
        let otherChat = try reply(["senderSession": sender])
        for message in [scheduled, direct, otherChat] {
            #expect(!message.isForwardedTurnBoundary)
            #expect(cells(message).map(\.id) == [.row(message.id)])
            #expect(cells(message).allSatisfy { $0.page == nil })
        }
        #expect(try cells(reply([:])).compactMap(\.page).count == 3)
    }

    @MainActor
    @Test func `a split reply shows its time beside its first line`() throws {
        let text = (1...25).map { "Paragraph \($0)" }.joined(separator: "\n\n")
        let answer = testChatText(role: "assistant", text: text, at: 1, runID: "one", phase: "final_answer")
        let pages = try #require(ChatReplyPage.pages(answer, cache: ChatCompletedMarkdownCache()))
        try #require(pages.count == 3)
        let sent = 1_767_225_600_000.0
        let time = try #require(ChatMessageClock(timestamp: sent)?.time)
        func times(_ root: some View) -> [String] {
            let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 2400))
            defer { window.isHidden = true }
            window.rootViewController = UIHostingController(rootView: root)
            window.makeKeyAndVisible()
            window.rootViewController?.view.layoutIfNeeded()
            func collect(_ view: UIView) -> [String] {
                ((view as? ChatClockAnchor.Baseline)?.clock.map { [$0.time] } ?? []) + view.subviews.flatMap(collect)
            }
            return collect(window)
        }
        func bubble(_ page: ChatReplyPage?) -> some View {
            ChatMessageBubble(
                message: answer,
                metadata: ChatMessageMetadata(timestamp: sent, model: nil),
                style: .standard,
                markdownVariant: .standard,
                displayOptions: [],
                showsAssistantAvatar: false,
                contextWindowTokens: nil,
                userMessageExpanded: false,
                onToggleUserMessageExpanded: {},
                inlineWidgetScope: ChatInlineWidgetScope(
                    modelID: ObjectIdentifier(Self.self),
                    sessionTarget: OpenClawChatSessionTarget(sessionKey: "main", agentID: nil),
                    sessionGeneration: 0),
                mediaPlaybackAllowed: { false })
                .environment(\.openClawReplyPage, page)
        }
        func page(_ index: Int) -> some View {
            ChatReplyPageView(page: pages[index], message: answer, timestamp: sent, variant: .standard) { EmptyView() }
        }
        #expect(times(bubble(nil)) == [time])
        #expect(times(page(0)) == [time])
        #expect(times(page(1)).isEmpty)
        #expect(times(bubble(pages[2])).isEmpty)
    }
    #endif
}
