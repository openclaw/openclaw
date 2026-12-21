import Observation
import OpenClawKit
import OpenClawProtocol
import SwiftUI
import UIKit
import WebKit
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
private enum ChatTypingMainRunLoop {
    /// Checks readiness at the test's own stack base, without requiring the run loop to idle.
    /// An awaited continuation can instead resume inside UIKit's nested keyboard run loop, mid-SwiftUI
    /// update, where a retired composer is still attached and cleared but not yet replaced.
    static func settle(
        file: StaticString = #filePath,
        line: UInt = #line,
        until isSettled: @escaping @MainActor () -> Bool)
    {
        let runLoop = CFRunLoopGetMain()
        let deadline = Date(timeIntervalSinceNow: 5)
        var depth = 0
        let observer = CFRunLoopObserverCreateWithHandler(
            nil,
            CFRunLoopActivity([.entry, .beforeWaiting, .exit]).rawValue,
            true,
            CFIndex.max)
        { _, activity in
            switch activity {
            case .entry: depth += 1
            case .exit: depth -= 1
            default:
                // Avoid sleeping after SwiftUI commits readiness without delivering another input source.
                if depth == 1, MainActor.assumeIsolated(isSettled) { CFRunLoopStop(runLoop) }
            }
        }
        CFRunLoopAddObserver(runLoop, observer, .commonModes)
        defer { CFRunLoopRemoveObserver(runLoop, observer, .commonModes) }
        repeat {
            // A busy source can suppress beforeWaiting. Return after handling it, outside nested UIKit loops.
            CFRunLoopRunInMode(.defaultMode, max(0, deadline.timeIntervalSinceNow), true)
        } while !isSettled() && deadline.timeIntervalSinceNow > 0
        XCTAssertTrue(
            isSettled(),
            "Main run loop did not reach the expected state at the test's stack base",
            file: file,
            line: line)
    }
}

@MainActor
private final class ChatTypingKeyboardLoop {
    private(set) var didRun = false
    private(set) var isRunning = false

    func run(_ body: () -> Void) {
        self.didRun = true
        self.isRunning = true
        defer { self.isRunning = false }
        body()
        // Model UIKit's nested keyboard run loop: drain queued main work, including resumed main-actor jobs.
        for _ in 0..<8 {
            RunLoop.main.run(mode: .default, before: .distantPast)
        }
    }
}

@MainActor
private final class ChatTypingRenderProbe {
    private(set) var renderedPhase: Int?
    private(set) var renderedPresentationID: UUID?

    func record(_ phase: Int, presentationID: UUID? = nil) {
        self.renderedPhase = phase
        self.renderedPresentationID = presentationID
    }
}

private struct ChatTypingRenderBoundary: UIViewRepresentable {
    let phase: Int
    let probe: ChatTypingRenderProbe
    var presentationID: UUID?

    func makeUIView(context: Context) -> UIView {
        UIView()
    }

    func updateUIView(_: UIView, context: Context) {
        // Record only; tests read the phase after their own run loop settles.
        self.probe.record(self.phase, presentationID: self.presentationID)
    }
}

/// RootSidebarObscuredEnvironment publishes its cover in onChange. Observe the value
/// ChatProTab actually receives before sending a command or toggling the cover again.
private struct ChatTypingCoverBoundary: View {
    @OpenClawChatObscured private var isObscured
    let probe: ChatTypingRenderProbe

    var body: some View {
        ChatTypingRenderBoundary(phase: self.isObscured ? 1 : 0, probe: self.probe)
    }
}

private struct ChatTypingSubmissionBoundary: View {
    @Environment(NodeAppModel.self) private var appModel
    let probe: ChatTypingRenderProbe

    var body: some View {
        let cards = self.appModel.chatPresentation.viewModel?.visibleQuestionCards ?? []
        let submitting = cards.contains { $0.status() == .submitting }
        let ready = submitting && self.appModel.pendingDesktopCommand == nil
        ChatTypingRenderBoundary(
            phase: ready ? 1 : 0,
            probe: self.probe,
            presentationID: self.appModel.chatPresentation.presentationID)
    }
}

private struct ChatTypingRenderedOwner: View {
    var rootCover = RootSidebarPresentation(isPresented: false)
    let sidebar = RootSidebarPresentation(isPresented: false)
    let coverProbe = ChatTypingRenderProbe()
    let desktopProbe = ChatTypingRenderProbe()
    let submissionProbe = ChatTypingRenderProbe()

    var body: some View {
        NavigationStack {
            ChatProTab(
                onDesktopVisibilityChange: { self.desktopProbe.record($0 ? 1 : 0) },
                headerSidebarAction: nil,
                startFirstGatewaySetup: nil)
        }
        .background(ChatTypingCoverBoundary(probe: self.coverProbe))
        .background(ChatTypingSubmissionBoundary(probe: self.submissionProbe))
        .modifier(RootSidebarObscuredEnvironment(
            presentation: self.sidebar, isDrawerLayout: false, isRootCovered: self.rootCover.isPresented))
    }
}

@MainActor
@Observable
private final class ChatTypingReadinessState {
    var composerEnabled = false
    var ancestorDisabled = false

    var renderedState: Int {
        (self.composerEnabled ? 1 : 0) + (self.ancestorDisabled ? 2 : 0)
    }
}

private struct ChatTypingRenderedComposer: View {
    let viewModel: OpenClawChatViewModel
    let readiness: ChatTypingReadinessState
    let probe: ChatTypingRenderProbe

    var body: some View {
        NavigationStack {
            OpenClawChatView(
                viewModel: self.viewModel,
                composerChrome: .clean,
                isComposerEnabled: self.readiness.composerEnabled)
                .disabled(self.readiness.ancestorDisabled)
                .overlay(alignment: .topLeading) {
                    ChatTypingRenderBoundary(
                        phase: self.readiness.renderedState,
                        probe: self.probe)
                        .frame(width: 1, height: 1)
                        .allowsHitTesting(false)
                }
        }
    }
}

/// XCTest keeps key-window checks outside Swift Testing's concurrent suites.
@MainActor
final class ChatTypingFocusTests: XCTestCase {
    func testVoiceNoteRecordingDisablesAndUnfocusesDraftEditor() async throws {
        @MainActor
        final class FakeCapture: VoiceNoteAudioCapture {
            func requestPermission() async -> Bool {
                true
            }

            func start(url: URL) throws {
                try Data("voice-note".utf8).write(to: url)
            }

            func stop() -> TimeInterval {
                2.0
            }

            func cancel() {}
            func setFailureHandler(_: @escaping @MainActor () -> Void) {}
        }

        let scene = try XCTUnwrap(
            UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
                .first { $0.activationState == .foregroundActive },
            "The typing test requires an active app scene; an offscreen host cannot establish keyboard focus.")
        let previousKeyWindow = scene.windows.first(where: \.isKeyWindow)
        let key = OpenClawVoiceNoteHoldPreferences.enabledKey
        let hadPrevious = UserDefaults.standard.object(forKey: key) != nil
        let previousValue = UserDefaults.standard.bool(forKey: key)
        defer {
            if hadPrevious {
                UserDefaults.standard.set(previousValue, forKey: key)
            } else {
                UserDefaults.standard.removeObject(forKey: key)
            }
        }

        for holdMicEnabled in [false, true] {
            UserDefaults.standard.set(holdMicEnabled, forKey: key)
            let recorder = OpenClawVoiceNoteRecorder(capture: FakeCapture())
            let appModel = NodeAppModel(voiceNoteRecorder: recorder)
            appModel.enterScreenshotFixtureMode()
            let owner = appModel.chatPresentation
            defer {
                recorder.cancel()
                owner.viewModel?.detachTransport()
            }
            owner.sync(appModel: appModel)
            let model = try XCTUnwrap(owner.viewModel)

            let gatewayController = GatewayConnectionController(appModel: appModel, startDiscovery: false)
            let controller = UIHostingController(rootView: ChatTypingRenderedOwner()
                .environment(AppAppearanceModel())
                .environment(appModel)
                .environment(appModel.voiceWake)
                .environment(gatewayController))
            let window = UIWindow(windowScene: scene)
            window.frame = scene.screen.bounds
            window.rootViewController = controller
            window.makeKeyAndVisible()
            defer {
                window.endEditing(true)
                window.isHidden = true
                window.rootViewController = nil
                previousKeyWindow?.makeKeyAndVisible()
            }
            let waitUntil: (@MainActor () -> Bool) async -> Bool = { condition in
                let deadline = Date(timeIntervalSinceNow: 5)
                while !condition(), deadline.timeIntervalSinceNow > 0 {
                    try? await Task.sleep(nanoseconds: 20_000_000)
                }
                return condition()
            }
            let flushMainQueue: () async -> Void = {
                await withCheckedContinuation { continuation in
                    DispatchQueue.main.async { continuation.resume() }
                }
            }

            controller.view.setNeedsLayout()
            controller.view.layoutIfNeeded()
            let composerAppeared = await waitUntil { Self.composer(in: controller.view) != nil }
            XCTAssertTrue(composerAppeared)
            await flushMainQueue()

            let editor = try XCTUnwrap(Self.composer(in: controller.view))
            XCTAssertTrue(editor.becomeFirstResponder())
            XCTAssertTrue(editor.isFirstResponder)
            editor.insertText("Keep this draft")
            XCTAssertEqual(model.input, "Keep this draft")

            let started = await recorder.start()
            XCTAssertTrue(started)
            if holdMicEnabled {
                let locked = await waitUntil {
                    guard let current = Self.composer(in: controller.view) else { return false }
                    return !current.isFirstResponder && !current.isEditable && !current.isSelectable
                }
                XCTAssertTrue(locked)
                let hiddenEditor = try XCTUnwrap(Self.composer(in: controller.view))
                XCTAssertFalse(hiddenEditor.isFirstResponder)
                XCTAssertFalse(hiddenEditor.isEditable)
                XCTAssertFalse(hiddenEditor.isSelectable)
                XCTAssertEqual(
                    hiddenEditor.delegate?.textView?(
                        hiddenEditor,
                        shouldChangeTextIn: NSRange(location: 0, length: 0),
                        replacementText: "X"),
                    false)
            } else {
                let unmounted = await waitUntil { Self.composers(in: controller.view).isEmpty }
                XCTAssertTrue(unmounted)
                XCTAssertFalse(editor.isFirstResponder)
            }
            XCTAssertEqual(model.input, "Keep this draft")

            recorder.cancel()
            let unlocked = await waitUntil {
                guard let current = Self.composer(in: controller.view) else { return false }
                return current.isEditable && current.isSelectable
            }
            XCTAssertTrue(unlocked)
            XCTAssertEqual(model.input, "Keep this draft")
        }
    }

    func testLongAgentPlaceholderFitsOneLineAtCompactWidth() {
        let size = CGSize(width: 130, height: 300)
        func height(_ text: String) -> CGFloat {
            UIHostingController(rootView: ChatComposerPlaceholder(text: text, compactText: nil))
                .sizeThatFits(in: size).height
        }
        let singleLine = height("Message")
        XCTAssertGreaterThan(singleLine, 0)
        XCTAssertEqual(height("Message Research assistant"), singleLine, accuracy: 0.5)
    }

    private enum TalkDraft {
        case empty
        case text
        case attachment
    }

    func testEndTalkRemainsSeparateFromRunAndDraftActions() throws {
        let appModel = NodeAppModel()
        appModel.enterScreenshotFixtureMode()
        appModel.chatPresentation.sync(appModel: appModel)
        let model = try XCTUnwrap(appModel.chatPresentation.viewModel)
        defer { model.detachTransport() }
        let cases: [(run: Bool, draft: TalkDraft, live: ChatComposerPrimaryRole?, off: ChatComposerPrimaryRole)] = [
            (false, .empty, nil, .talk),
            (true, .empty, .stop, .stop),
            (false, .text, nil, .send),
            (true, .text, .stop, .send),
            (false, .attachment, nil, .send),
            (true, .attachment, .stop, .send),
        ]
        for scenario in cases {
            model.pendingRuns = scenario.run ? ["accepted-run"] : []
            model.input = scenario.draft == .text ? "Keep this draft" : ""
            model.attachments = scenario.draft == .attachment ? [OpenClawPendingAttachment(
                url: nil, data: Data([1, 2, 3]), fileName: "image.png", mimeType: "image/png", preview: nil)] : []
            for talkActive in [false, true] {
                let composer = OpenClawChatComposer(
                    viewModel: model,
                    style: .standard,
                    showsSessionSwitcher: false,
                    userAccent: nil,
                    composerChrome: .clean,
                    isComposerEnabled: true,
                    isAttachmentInputEnabled: true,
                    messagePlaceholder: nil,
                    talkControl: OpenClawChatTalkControl(
                        isEnabled: talkActive,
                        isListening: talkActive,
                        isSpeaking: false,
                        isGatewayConnected: true,
                        statusText: "",
                        providerLabel: "",
                        toggle: { _ in }),
                    dictationControl: nil,
                    voiceNoteControl: nil)
                let expected = talkActive ? scenario.live : scenario.off
                let context = "Talk=\(talkActive), run=\(scenario.run), draft=\(scenario.draft)"
                XCTAssertEqual(composer.phonePrimaryRole, expected, context)
                XCTAssertEqual(
                    try Self.renderedControlCount(composer.cleanCaptureAndPrimaryControls.body),
                    expected == nil ? 0 : 1,
                    context)
            }
        }
    }

    private static func renderedControlCount(_ content: some View) throws -> Int {
        var count = 0
        func capture(_ subviews: SubviewsCollection) -> some View {
            count = subviews.count
            return Color.clear.frame(width: 1, height: 1)
        }
        let renderer = ImageRenderer(content: Group(subviews: content) { capture($0) })
        _ = try XCTUnwrap(renderer.uiImage)
        return count
    }

    func testComposerShowsOnePrimaryButtonDuringResponse() throws {
        let appModel = NodeAppModel()
        appModel.enterScreenshotFixtureMode()
        appModel.chatPresentation.sync(appModel: appModel)
        let model = try XCTUnwrap(appModel.chatPresentation.viewModel)
        defer { model.detachTransport() }
        let composer = OpenClawChatComposer(
            viewModel: model,
            style: .standard,
            showsSessionSwitcher: false,
            userAccent: nil,
            composerChrome: .clean,
            isComposerEnabled: true,
            isAttachmentInputEnabled: true,
            messagePlaceholder: nil,
            talkControl: nil,
            dictationControl: nil,
            voiceNoteControl: nil)
        model.pendingRuns.insert("active-response")
        model.input = "Keep this follow-up draft"

        let image = try XCTUnwrap(ImageRenderer(content: HStack(spacing: 4) {
            composer.cleanTrailingControl
        }
        .padding(8)
        .background(Color.black)).uiImage)
        let attachment = XCTAttachment(image: image)
        attachment.name = "active-response-draft-controls"
        attachment.lifetime = .keepAlways
        self.add(attachment)

        func primaryControlCount() throws -> Int {
            var count = 0
            func capture(_ subviews: SubviewsCollection) -> some View {
                count = subviews.count
                return Color.clear.frame(width: 1, height: 1)
            }
            let renderer = ImageRenderer(content: Group(subviews: composer.cleanTrailingControl) { capture($0) })
            _ = try XCTUnwrap(renderer.uiImage)
            return count
        }

        XCTAssertEqual(try primaryControlCount(), 1)
        // The fixture has no outbox, so this draft cannot go out during the reply. Send waits, disabled,
        // instead of turning into a Stop that would end the reply.
        XCTAssertEqual(composer.phonePrimaryRole, .send)
        XCTAssertFalse(model.canSend)
        XCTAssertNil(model.send())
        XCTAssertEqual(model.input, "Keep this follow-up draft")
        XCTAssertTrue(model.pendingRuns.contains("active-response"))
        model.input = ""
        XCTAssertEqual(try primaryControlCount(), 1)
        XCTAssertEqual(composer.phonePrimaryRole, .stop)
        model.input = "Keep this follow-up draft"
        model.pendingRuns.removeAll()
        XCTAssertEqual(try primaryControlCount(), 1)
        XCTAssertEqual(composer.phonePrimaryRole, .send)
        XCTAssertEqual(model.input, "Keep this follow-up draft")
    }

    func testInitialAgentHydrationPreservesFocusedTypingWithinAccount() throws {
        for changesAccount in [true, false] {
            try Self.checkTyping(changesAccount: changesAccount)
        }
    }

    func testComposerDisabledReadinessAndRecovery() throws {
        try Self.checkComposerReadiness(disabledByAncestor: false)
    }

    func testAncestorDisabledComposerReadinessAndRecovery() throws {
        try Self.checkComposerReadiness(disabledByAncestor: true)
    }

    func testSettleWaitsAtStackBaseForReplacedEditor() {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 480))
        let retiredEditor = UITextView()
        window.addSubview(retiredEditor)
        let replacementEditor = UITextView()
        let keyboardLoop = ChatTypingKeyboardLoop()
        RunLoop.main.perform {
            MainActor.assumeIsolated {
                keyboardLoop.run {
                    retiredEditor.removeFromSuperview()
                    // The replacement lands on a later main-queue turn, as a deferred SwiftUI commit does.
                    DispatchQueue.main.async { window.addSubview(replacementEditor) }
                }
            }
        }

        ChatTypingMainRunLoop.settle { replacementEditor.window === window }

        XCTAssertTrue(keyboardLoop.didRun)
        XCTAssertFalse(keyboardLoop.isRunning, "The wait must return after the nested keyboard loop unwinds.")
        XCTAssertNil(retiredEditor.window)
        XCTAssertTrue(replacementEditor.window === window)
    }

    func testSettleDoesNotRequireAnIdleRunLoop() throws {
        var ready = false
        var context = CFRunLoopSourceContext()
        context.perform = { _ in }
        let source = try XCTUnwrap(CFRunLoopSourceCreate(nil, 0, &context))
        let pressure = CFRunLoopObserverCreateWithHandler(
            nil, CFRunLoopActivity.beforeSources.rawValue, true, 0)
        { _, _ in
            ready = true
            // A continuously ready source prevents beforeWaiting, even after rendering is ready.
            CFRunLoopSourceSignal(source)
        }
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .defaultMode)
        CFRunLoopAddObserver(CFRunLoopGetMain(), pressure, .defaultMode)
        defer {
            CFRunLoopRemoveObserver(CFRunLoopGetMain(), pressure, .defaultMode)
            CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .defaultMode)
        }

        ChatTypingMainRunLoop.settle { ready }

        XCTAssertTrue(ready)
    }

    private static func checkComposerReadiness(disabledByAncestor: Bool) throws {
        let scene = try XCTUnwrap(
            UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
                .first { $0.activationState == .foregroundActive },
            "The readiness test requires an active app scene.")
        let previousKeyWindow = scene.windows.first(where: \.isKeyWindow)
        let appModel = NodeAppModel()
        appModel.enterScreenshotFixtureMode()
        let owner = appModel.chatPresentation
        owner.sync(appModel: appModel)
        let model = try XCTUnwrap(owner.viewModel)
        defer { model.detachTransport() }
        model.input = ""

        let readiness = ChatTypingReadinessState()
        readiness.composerEnabled = disabledByAncestor
        readiness.ancestorDisabled = disabledByAncestor
        let probe = ChatTypingRenderProbe()
        let controller = UIHostingController(rootView: ChatTypingRenderedComposer(
            viewModel: model,
            readiness: readiness,
            probe: probe))
        let window = UIWindow(windowScene: scene)
        window.frame = scene.screen.bounds
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer {
            window.endEditing(true)
            window.isHidden = true
            window.rootViewController = nil
            previousKeyWindow?.makeKeyAndVisible()
        }
        controller.view.setNeedsLayout()
        controller.view.layoutIfNeeded()
        Self.settleRender(probe, phase: readiness.renderedState)
        let editor = try XCTUnwrap(Self.composer(in: controller.view))
        XCTAssertTrue(window.isKeyWindow)
        XCTAssertTrue(editor.window === window)
        XCTAssertFalse(editor.isEditable)
        XCTAssertFalse(editor.isSelectable)
        XCTAssertTrue(editor.accessibilityTraits.contains(.notEnabled))
        XCTAssertFalse(editor.isFirstResponder)

        for suffix in ["draft", " resumed"] {
            if disabledByAncestor {
                readiness.ancestorDisabled = false
            } else {
                readiness.composerEnabled = true
            }
            Self.settleRender(probe, phase: readiness.renderedState)
            XCTAssertTrue(Self.composer(in: controller.view) === editor)
            XCTAssertTrue(editor.isEditable)
            XCTAssertTrue(editor.isSelectable)
            XCTAssertFalse(editor.accessibilityTraits.contains(.notEnabled))
            guard editor.becomeFirstResponder(), editor.isFirstResponder else {
                XCTFail("The enabled composer must acquire native keyboard focus.")
                return
            }
            let expectedDraft = model.input + suffix
            editor.insertText(suffix)
            XCTAssertEqual(model.input, expectedDraft)
            XCTAssertEqual(editor.text, expectedDraft)

            if disabledByAncestor {
                readiness.ancestorDisabled = true
            } else {
                readiness.composerEnabled = false
            }
            Self.settleRender(probe, phase: readiness.renderedState)
            XCTAssertTrue(Self.composer(in: controller.view) === editor)
            XCTAssertFalse(editor.isEditable)
            XCTAssertFalse(editor.isSelectable)
            XCTAssertTrue(editor.accessibilityTraits.contains(.notEnabled))
            XCTAssertFalse(editor.isFirstResponder)
            XCTAssertEqual(model.input, expectedDraft)
            XCTAssertEqual(editor.text, expectedDraft)
        }
    }

    func testSessionSwitchRetiresCommandDesktopBeforePresentingNewQuestion() async throws {
        try await self.checkCommandDesktopReplacement(reconnect: false)
    }

    func testReconnectRetiresCommandDesktopBeforePresentingNewQuestion() async throws {
        try await self.checkCommandDesktopReplacement(reconnect: true)
    }

    private static func desktopQuestion(source: String) throws -> QuestionRecord {
        try JSONDecoder().decode(QuestionRecord.self, from: Data(#"""
        {
          "id":"\#(source)-request","sessionKey":"agent:main:desktop-b","runId":"\#(source)-run",
          "createdAtMs":1000000,"expiresAtMs":4000000000000,"status":"pending",
          "questions":[{"questionId":"required_action","header":"Manual step","question":"Confirm the desktop.",
            "desktop":{"source":{"kind":"environment","environmentId":"\#(source)"}},
            "options":[{"label":"Ready to recheck"},{"label":"Stop this task"}],"isOther":false}]
        }
        """#.utf8))
    }

    func testBackKeepsEachQuestionDesktopDismissedDuringSubmission() throws {
        let app = NodeAppModel()
        app.enterScreenshotFixtureMode()
        app.focusChatSession("agent:main:desktop-b")
        let owner = app.chatPresentation
        owner.sync(appModel: app)
        let model = try XCTUnwrap(owner.viewModel)
        defer { model.detachTransport() }
        let first = try Self.desktopQuestion(source: "desktop-a")
        let second = try Self.desktopQuestion(source: "desktop-b")
        model.upsertQuestion(first)
        model.upsertQuestion(second)
        let cards = model.visibleQuestionCards
        let firstCard = try XCTUnwrap(cards.first { $0.id == first.id })
        var presentations = ChatDesktopPresentations()
        let automatic = try XCTUnwrap(presentations.automatic(in: model))
        XCTAssertEqual(automatic.requestID, first.id)
        presentations.record(automatic, cards: cards)
        XCTAssertNil(presentations.automatic(in: model))

        let secondCard = try XCTUnwrap(cards.first { $0.id == second.id })
        let manual = try XCTUnwrap(model.pendingDesktopHandoffs.first { $0.requestID == second.id })
        XCTAssertTrue(firstCard.beginSkip())
        XCTAssertTrue(secondCard.beginSkip())
        XCTAssertTrue(model.pendingDesktopHandoffs.isEmpty)
        secondCard.failSubmission("Try again")
        XCTAssertEqual(model.activeDesktopHandoffs, [automatic, manual])
        XCTAssertEqual(model.pendingDesktopHandoffs, [manual])
        XCTAssertNil(presentations.automatic(in: model))

        // The second question is available to open by hand while the first is submitting.
        presentations.record(manual, cards: cards)
        firstCard.failSubmission("Try again")
        XCTAssertNil(presentations.automatic(in: model))

        model.suspendDesktopHandoffs()
        model.upsertQuestion(second)
        XCTAssertEqual(model.pendingDesktopHandoffs, [manual])
        XCTAssertNil(presentations.automatic(in: model))
        presentations.interrupt(manual)
        XCTAssertEqual(presentations.automatic(in: model), manual)
        model.upsertQuestion(first)
        XCTAssertNil(presentations.automatic(in: model))
    }

    func testFirstConnectionNotifiesTheRetainedChatOwner() throws {
        let app = NodeAppModel()
        app.enterScreenshotFixtureMode()
        let owner = app.chatPresentation
        owner.sync(appModel: app)
        let model = try XCTUnwrap(owner.viewModel)
        defer { model.detachTransport() }

        app.activeGatewayConnectConfig = try Self.gatewayConfig(token: "synthetic-desktop-session")
        let probe = ChatTypingRenderProbe()
        let current = withObservationTracking {
            owner.isCurrent(appModel: app)
        } onChange: {
            MainActor.assumeIsolated { probe.record(1) }
        }
        XCTAssertFalse(current)
        owner.sync(appModel: app)
        XCTAssertTrue(owner.viewModel === model)
        XCTAssertTrue(owner.isCurrent(appModel: app))
        XCTAssertEqual(probe.renderedPhase, 1)
    }

    func testReconnectDefersConfirmedDesktopUntilChatOwnerIsCurrent() async throws {
        try await self.checkCommandDesktopReplacement(reconnect: true, delayOwner: true)
    }

    private func checkCommandDesktopReplacement(reconnect: Bool, delayOwner: Bool = false) async throws {
        try await withUserDefaults(["node.displayName": "Desktop Test Node"]) {
            try await self.runCommandDesktopReplacement(reconnect: reconnect, delayOwner: delayOwner)
        }
    }

    private func runCommandDesktopReplacement(reconnect: Bool, delayOwner: Bool) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let previousKeyWindow = scene.windows.first(where: \.isKeyWindow)
        let app = NodeAppModel()
        if reconnect {
            await app.prepareClientDatabases()
            app.apply(.connected(GatewaySessionInfo(hasAdminScope: true)), to: .operator, route: nil)
            app.focusChatSession("agent:main:desktop-b")
        } else {
            app.enterScreenshotFixtureMode()
        }
        let gatewayController = GatewayConnectionController(appModel: app, startDiscovery: false)
        var config = try Self.gatewayConfig(token: "synthetic-desktop-session")
        config.nodeOptions = await gatewayController.makeConnectOptions(deviceAuthGatewayID: nil)
        var replacementConfig = try Self.gatewayConfig(token: "synthetic-pending-session")
        replacementConfig.nodeOptions = config.nodeOptions
        app.activeGatewayConnectConfig = config
        let owner = app.chatPresentation
        owner.sync(appModel: app)
        let model = try XCTUnwrap(owner.viewModel)
        defer { model.detachTransport() }
        await model.bootstrapTask?.value
        let presentationID = owner.presentationID
        let rootCover = RootSidebarPresentation(isPresented: false)
        let renderedOwner = ChatTypingRenderedOwner(rootCover: rootCover)
        let controller = UIHostingController(rootView: renderedOwner
            .environment(AppAppearanceModel())
            .environment(app)
            .environment(app.voiceWake)
            .environment(gatewayController)
            .environment(\.scenePhase, .active))
        let window = UIWindow(windowScene: scene)
        window.frame = scene.screen.bounds
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previousKeyWindow?.makeKeyAndVisible()
        }
        controller.view.layoutIfNeeded()
        ChatTypingMainRunLoop.settle {
            renderedOwner.coverProbe.renderedPhase == 0 && Self.composer(in: controller.view) != nil
        }

        app.pendingDesktopCommand = .init(
            sourceID: "desktop-a",
            open: true,
            sessionKey: model.sessionKey,
            agentID: "main",
            authorityGeneration: app.operatorAuthorityGeneration)
        ChatTypingMainRunLoop.settle { Self.desktopWebView(in: controller.view) != nil }
        // The embedded Back action targets the Gateway root. Use the mounted delegate
        // without racing WebKit's initial navigation to the synthetic fixture host.
        func embeddedBack(_ desktop: WKWebView) throws {
            let delegate = try XCTUnwrap(desktop.navigationDelegate as? AuthenticatedControlUIWebViewCoordinator)
            let root = try XCTUnwrap(URL(string: "https://typing-focus.example.test/"))
            delegate.decideNavigation(to: root, isMainFrame: true) { XCTAssertEqual($0, .cancel) }
        }
        let commandDesktop = try XCTUnwrap(Self.desktopWebView(in: controller.view))
        if reconnect {
            app.pendingDesktopCommand = .init(
                sourceID: nil,
                open: false,
                sessionKey: model.sessionKey,
                agentID: "main",
                authorityGeneration: app.operatorAuthorityGeneration)
        } else {
            try embeddedBack(commandDesktop)
        }
        ChatTypingMainRunLoop.settle { Self.desktopWebView(in: controller.view) == nil }
        app.pendingDesktopCommand = .init(
            sourceID: "desktop-a",
            open: true,
            sessionKey: model.sessionKey,
            agentID: "main",
            authorityGeneration: app.operatorAuthorityGeneration)
        ChatTypingMainRunLoop.settle {
            renderedOwner.desktopProbe.renderedPhase == 1 && Self.desktopWebView(in: controller.view) != nil
        }
        let originalDesktop = try XCTUnwrap(Self.desktopWebView(in: controller.view))
        XCTAssertFalse(originalDesktop === commandDesktop)

        let record = try Self.desktopQuestion(source: "desktop-b")
        if reconnect {
            model.upsertQuestion(record)
            XCTAssertEqual(model.pendingDesktopHandoffs.first?.sourceID, "desktop-b")
            app.apply(.dropped, to: .operator, route: nil)
            owner.sync(appModel: app)
            ChatTypingMainRunLoop.settle {
                renderedOwner.desktopProbe.renderedPhase == 0 && Self.desktopWebView(in: controller.view) == nil
            }
            app.apply(.connected(GatewaySessionInfo(hasAdminScope: true)), to: .operator, route: nil)
            XCTAssertTrue(model.pendingDesktopHandoffs.isEmpty)
        } else {
            app.focusChatSession("agent:main:desktop-b")
        }
        owner.sync(appModel: app)
        await model.bootstrapTask?.value
        XCTAssertTrue(owner.viewModel === model)
        XCTAssertEqual(owner.presentationID, presentationID)
        rootCover.isPresented = true
        ChatTypingMainRunLoop.settle { renderedOwner.coverProbe.renderedPhase == 1 }
        model.upsertQuestion(record)
        app.pendingDesktopCommand = .init(
            sourceID: "covered",
            open: true,
            sessionKey: model.sessionKey,
            agentID: "main",
            authorityGeneration: app.operatorAuthorityGeneration)
        ChatTypingMainRunLoop.settle { app.pendingDesktopCommand == nil }
        XCTAssertNil(Self.desktopWebView(in: controller.view))
        XCTAssertEqual(renderedOwner.desktopProbe.renderedPhase, 0)
        XCTAssertEqual(model.pendingDesktopHandoffs.first?.sourceID, "desktop-b")
        if delayOwner {
            // RootTabs can still be reconciling the same route as the cover lifts.
            // The stale owner must neither open nor consume this confirmed request.
            app.activeGatewayConnectConfig = replacementConfig
            XCTAssertEqual(owner.ownerID, app.chatViewModelOwnerID)
            XCTAssertFalse(owner.isCurrent(appModel: app))
        }
        rootCover.isPresented = false
        ChatTypingMainRunLoop.settle { renderedOwner.coverProbe.renderedPhase == 0 }
        if delayOwner {
            XCTAssertNil(Self.desktopWebView(in: controller.view))
            XCTAssertEqual(renderedOwner.desktopProbe.renderedPhase, 0)
            app.activeGatewayConnectConfig = config
        }
        XCTAssertTrue(owner.isCurrent(appModel: app))
        ChatTypingMainRunLoop.settle {
            guard let desktop = Self.desktopWebView(in: controller.view) else { return false }
            return renderedOwner.desktopProbe.renderedPhase == 1 && desktop !== originalDesktop
        }
        func confirmAfterReconnect(file: StaticString = #filePath, line: UInt = #line) async {
            app.apply(.dropped, to: .operator, route: nil)
            owner.sync(appModel: app)
            ChatTypingMainRunLoop.settle(file: file, line: line) {
                renderedOwner.desktopProbe.renderedPhase == 0 && Self.desktopWebView(in: controller.view) == nil
            }
            app.apply(.connected(GatewaySessionInfo(hasAdminScope: true)), to: .operator, route: nil)
            owner.sync(appModel: app)
            await model.bootstrapTask?.value
            XCTAssertTrue(owner.viewModel === model, file: file, line: line)
            XCTAssertTrue(model.pendingDesktopHandoffs.isEmpty, file: file, line: line)
            model.upsertQuestion(record)
        }
        if reconnect {
            await confirmAfterReconnect()
            ChatTypingMainRunLoop.settle { Self.desktopWebView(in: controller.view)?.isHidden == false }
        }
        let questionDesktop = try XCTUnwrap(Self.desktopWebView(in: controller.view))
        try embeddedBack(questionDesktop)
        ChatTypingMainRunLoop.settle { renderedOwner.desktopProbe.renderedPhase == 0 && questionDesktop.isHidden }
        XCTAssertTrue(Self.desktopWebView(in: controller.view) === questionDesktop)
        if reconnect {
            await confirmAfterReconnect()
            rootCover.isPresented = true
            ChatTypingMainRunLoop.settle { renderedOwner.coverProbe.renderedPhase == 1 }
            rootCover.isPresented = false
            ChatTypingMainRunLoop.settle { renderedOwner.coverProbe.renderedPhase == 0 }
            XCTAssertNil(Self.desktopWebView(in: controller.view))
        }
        XCTAssertEqual(model.pendingDesktopHandoffs.first?.sourceID, "desktop-b")
        XCTAssertEqual(model.visibleQuestionCards.first?.status(), .pending)

        guard delayOwner else { return }
        app.activeGatewayConnectConfig = replacementConfig
        owner.sync(appModel: app)
        let replacement = try XCTUnwrap(owner.viewModel)
        defer { replacement.detachTransport() }
        await replacement.bootstrapTask?.value
        XCTAssertFalse(replacement === model)
        XCTAssertNotEqual(owner.presentationID, presentationID)
        // Bootstrap finishes independently of SwiftUI. Let Chat retire the old
        // viewer before presenting a command for its replacement.
        ChatTypingMainRunLoop.settle { renderedOwner.submissionProbe.renderedPresentationID == owner.presentationID }
        XCTAssertTrue(owner.isCurrent(appModel: app))
        XCTAssertTrue(replacement.pendingDesktopHandoffs.isEmpty)
        XCTAssertNil(Self.desktopWebView(in: controller.view))

        func showCommand(_ source: String) throws -> WKWebView {
            let previous = Self.desktopWebView(in: controller.view)
            app.pendingDesktopCommand = .init(
                sourceID: source,
                open: true,
                sessionKey: replacement.sessionKey,
                agentID: "main",
                authorityGeneration: app.operatorAuthorityGeneration)
            ChatTypingMainRunLoop.settle {
                guard let current = Self.desktopWebView(in: controller.view) else { return false }
                return current !== previous && renderedOwner.desktopProbe.renderedPhase == 1
            }
            return try XCTUnwrap(Self.desktopWebView(in: controller.view))
        }
        _ = try showCommand("first-command")
        let first = try Self.desktopQuestion(source: "desktop-c")
        replacement.upsertQuestion(first)
        let blockingDesktop = try showCommand("next-command")
        try embeddedBack(blockingDesktop)
        ChatTypingMainRunLoop.settle {
            renderedOwner.desktopProbe.renderedPhase == 0 && Self.desktopWebView(in: controller.view) == nil
        }
        try replacement.upsertQuestion(Self.desktopQuestion(source: "desktop-d"))
        XCTAssertEqual(replacement.pendingDesktopHandoffs.first?.sourceID, "desktop-c")
        ChatTypingMainRunLoop.settle {
            renderedOwner.desktopProbe.renderedPhase == 1 && Self.desktopWebView(in: controller.view)?.isHidden == false
        }
        let visible = try XCTUnwrap(Self.desktopWebView(in: controller.view))
        let delegate = try XCTUnwrap(visible.navigationDelegate as? AuthenticatedControlUIWebViewCoordinator)
        let expected = ControlUIHubPage.desktop(source: "desktop-c", session: replacement.sessionKey)
        let other = ControlUIHubPage.desktop(source: "desktop-d", session: replacement.sessionKey)
        let current = app.activeGatewayConnectConfig
        let firstURL = try XCTUnwrap(expected.url(config: current))
        let nextURL = try XCTUnwrap(other.url(config: current))
        XCTAssertEqual(delegate.navigationDecision(to: firstURL, isMainFrame: true), .allow)
        XCTAssertEqual(delegate.navigationDecision(to: nextURL, isMainFrame: true), .cancelAndExitScope)
        try embeddedBack(visible)
        ChatTypingMainRunLoop.settle { visible.isHidden && renderedOwner.desktopProbe.renderedPhase == 0 }
        let card = try XCTUnwrap(replacement.visibleQuestionCards.first { $0.id == first.id })
        XCTAssertTrue(card.beginSkip())
        XCTAssertEqual(replacement.pendingDesktopHandoffs.first?.sourceID, "desktop-d")
        app.pendingDesktopCommand = .init(
            sourceID: "stale-command",
            open: true,
            sessionKey: replacement.sessionKey,
            agentID: "main",
            authorityGeneration: app.operatorAuthorityGeneration &- 1)
        // Clearing the command can precede SwiftUI applying the new desktop state.
        ChatTypingMainRunLoop.settle { renderedOwner.submissionProbe.renderedPhase == 1 }
        XCTAssertNil(app.pendingDesktopCommand)
        XCTAssertEqual(card.status(), .submitting)
        XCTAssertEqual(renderedOwner.desktopProbe.renderedPhase, 0)
        XCTAssertTrue(Self.desktopWebView(in: controller.view) === visible)
        XCTAssertTrue(visible.isHidden)
        card.markSkippedLocally()
        ChatTypingMainRunLoop.settle {
            guard let next = Self.desktopWebView(in: controller.view) else { return false }
            return next !== visible && !next.isHidden && renderedOwner.desktopProbe.renderedPhase == 1
        }
    }

    private static func desktopWebView(in view: UIView) -> WKWebView? {
        if let webView = view as? WKWebView { return webView }
        return view.subviews.lazy.compactMap { Self.desktopWebView(in: $0) }.first
    }

    private static func checkTyping(changesAccount: Bool) throws {
        let scene = try XCTUnwrap(
            UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
                .first { $0.activationState == .foregroundActive },
            "The typing test requires an active app scene; an offscreen host cannot establish keyboard focus.")
        let previousKeyWindow = scene.windows.first(where: \.isKeyWindow)
        let appModel = NodeAppModel()
        if changesAccount { appModel.enterScreenshotFixtureMode() }
        appModel.gatewayDefaultAgentId = nil
        appModel.activeGatewayConnectConfig = try Self.gatewayConfig(token: "synthetic-first-account")
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        if !changesAccount {
            let databases = try OpenClawClientDatabases(directoryURL: directory)
            let restore = ChatLaunchRestore()
            restore.finish(.init(databases: databases, snapshot: nil, portraits: [:]))
            appModel.finishChatLaunchRestore(restore, within: .seconds(5))
            appModel.apply(.attemptStarted, to: .operator, route: nil)
            XCTAssertFalse(appModel.hasVerifiedChatOfflineRoutingIdentity)
        }
        let owner = appModel.chatPresentation
        defer { owner.viewModel?.detachTransport() }
        owner.sync(appModel: appModel)
        let originalModel = try XCTUnwrap(owner.viewModel)
        let gatewayOwner = appModel.chatViewModelOwnerID
        let sessionKey = appModel.chatSessionKey
        guard appModel.chatDeliveryAgentId == nil else {
            XCTFail("The fixture must begin before default-agent hydration.")
            return
        }

        let gatewayController = GatewayConnectionController(appModel: appModel, startDiscovery: false)
        let controller = UIHostingController(rootView: ChatTypingRenderedOwner()
            .environment(AppAppearanceModel())
            .environment(appModel)
            .environment(appModel.voiceWake)
            .environment(gatewayController))
        let window = UIWindow(windowScene: scene)
        window.frame = scene.screen.bounds
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer {
            window.endEditing(true)
            window.isHidden = true
            window.rootViewController = nil
            previousKeyWindow?.makeKeyAndVisible()
        }
        controller.view.setNeedsLayout()
        controller.view.layoutIfNeeded()
        ChatTypingMainRunLoop.settle { Self.composer(in: controller.view) != nil }
        Self.completeDeferredInteractionUpdate()

        let originalEditor = try XCTUnwrap(Self.composer(in: controller.view))
        guard window.isKeyWindow, originalEditor.window === window else {
            XCTFail("The real composer must be onscreen.")
            return
        }
        guard originalEditor.isEditable, originalEditor.isSelectable else {
            XCTFail("The fixture composer must be enabled.")
            return
        }
        guard originalEditor.becomeFirstResponder(), originalEditor.isFirstResponder else {
            XCTFail("The fixture must acquire actual UIKit focus.")
            return
        }
        let draft = "Keep typing while the default agent resolves"
        originalEditor.insertText(draft)
        guard originalModel.input == draft else {
            XCTFail("UIKit input must reach the actual presentation model.")
            return
        }

        if !changesAccount {
            appModel.apply(.connected(GatewaySessionInfo(hasAdminScope: true)), to: .operator, route: nil)
        }
        appModel.gatewayDefaultAgentId = "main"
        if changesAccount {
            appModel.activeGatewayConnectConfig = try Self.gatewayConfig(token: "synthetic-second-account")
        }
        guard appModel.chatViewModelOwnerID == gatewayOwner, appModel.chatSessionKey == sessionKey else {
            XCTFail("The fixture must preserve the gateway owner and session key during hydration.")
            return
        }
        owner.sync(appModel: appModel)
        // Deliver input before any render, layout, or main-queue continuation.
        if changesAccount {
            originalEditor.insertText("X")
            XCTAssertEqual(owner.viewModel?.input, "", "An old account's editor must not write into the new account.")
        } else {
            let handoffEditor = try XCTUnwrap(Self.composer(in: controller.view))
            guard handoffEditor.window === window, handoffEditor.isFirstResponder else {
                XCTFail("Same-account hydration must preserve focused input before rendering.")
                return
            }
            handoffEditor.insertText("X")
            XCTAssertEqual(handoffEditor.text, draft + "X")
        }
        if originalModel !== owner.viewModel {
            XCTAssertEqual(originalModel.input, draft, "Typing must not update the retired model.")
        }
        // Wait for the committed swap: an account change replaces the editor, hydration keeps it.
        ChatTypingMainRunLoop.settle {
            let editors = Self.composers(in: controller.view)
            return editors.count == 1 && (editors[0] === originalEditor) != changesAccount
        }
        Self.completeDeferredInteractionUpdate()
        let currentModel = try XCTUnwrap(owner.viewModel)
        let currentEditor = try XCTUnwrap(Self.composer(in: controller.view))
        XCTAssertEqual(currentEditor === originalEditor, !changesAccount)
        guard window.isKeyWindow, currentEditor.window === window else {
            XCTFail("The committed composer must remain onscreen in the active window.")
            return
        }
        let committedDraft = changesAccount ? "" : draft + "X"
        XCTAssertEqual(appModel.chatDeliveryAgentId, "main")
        XCTAssertEqual(currentModel.input, committedDraft)
        XCTAssertEqual(currentEditor.text, committedDraft)
        XCTAssertTrue(currentEditor.isEditable && currentEditor.isSelectable)
        if changesAccount {
            guard currentEditor.becomeFirstResponder(), currentEditor.isFirstResponder else {
                XCTFail("The new account must accept its own fresh input.")
                return
            }
        } else {
            XCTAssertTrue(
                currentEditor.isFirstResponder,
                "Same-account hydration must not interrupt an active typing session.")
        }
        if currentEditor.isFirstResponder {
            let retiredInput = originalModel.input
            currentEditor.insertText("Y")
            XCTAssertEqual(currentModel.input, committedDraft + "Y")
            XCTAssertEqual(currentEditor.text, committedDraft + "Y")
            if originalModel !== currentModel {
                XCTAssertEqual(
                    originalModel.input,
                    retiredInput,
                    "Typing must not update a retired presentation model.")
            }
        }
    }

    @MainActor
    private static func settleRender(_ probe: ChatTypingRenderProbe, phase: Int) {
        ChatTypingMainRunLoop.settle { probe.renderedPhase == phase }
        self.completeDeferredInteractionUpdate()
    }

    @MainActor
    private static func completeDeferredInteractionUpdate() {
        // ChatComposerTextViewIOS deliberately applies interactivity on the next main-queue turn.
        let applied = XCTestExpectation(description: "Deferred composer interaction update")
        DispatchQueue.main.async { applied.fulfill() }
        XCTAssertEqual(XCTWaiter.wait(for: [applied], timeout: 5), .completed)
    }

    @MainActor
    private static func composer(in view: UIView) -> UITextView? {
        self.composers(in: view).first
    }

    @MainActor
    private static func composers(in view: UIView) -> [UITextView] {
        if let editor = view as? UITextView, editor.accessibilityIdentifier == "chat-message-input" {
            return [editor]
        }
        return view.subviews.flatMap { Self.composers(in: $0) }
    }

    private static func gatewayConfig(token: String) throws -> GatewayConnectConfig {
        try GatewayConnectConfig(
            url: XCTUnwrap(URL(string: "wss://typing-focus.example.test")),
            stableID: "typing-focus-fixture",
            tls: nil,
            token: token,
            bootstrapToken: nil,
            password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "ios",
                clientMode: "node",
                clientDisplayName: "Phone"))
    }
}
