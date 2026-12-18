import CoreGraphics
import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

@MainActor
struct ComputerActionServiceTests {
    private enum SyntheticPostError: Error {
        case failed
    }

    private actor AsyncSignal {
        private var signaled = false
        private var waiters: [CheckedContinuation<Void, Never>] = []

        func wait() async {
            guard !self.signaled else { return }
            await withCheckedContinuation { continuation in
                self.waiters.append(continuation)
            }
        }

        func signal() {
            self.signaled = true
            let waiters = self.waiters
            self.waiters.removeAll()
            for waiter in waiters {
                waiter.resume()
            }
        }
    }

    @MainActor
    private final class ActionProbe {
        let firstStarted = AsyncSignal()
        let releaseFirst = AsyncSignal()
        private(set) var enteredActionIDs: [Int] = []
        private(set) var activeActionCount = 0
        private(set) var maximumActiveActionCount = 0

        func perform(
            _ params: OpenClawComputerActParams,
            lifecycleGeneration: UInt64) async throws -> OpenClawComputerActResult
        {
            _ = lifecycleGeneration
            let actionID = Int(params.x ?? -1)
            self.enteredActionIDs.append(actionID)
            self.activeActionCount += 1
            self.maximumActiveActionCount = max(
                self.maximumActiveActionCount,
                self.activeActionCount)
            defer { self.activeActionCount -= 1 }

            if actionID == 1 {
                await self.firstStarted.signal()
                await self.releaseFirst.wait()
            }
            try Task.checkCancellation()
            return OpenClawComputerActResult(ok: true)
        }
    }

    @MainActor
    private final class LifecycleReleaseProbe {
        var allowed: Bool
        private(set) var attempts = 0

        init(allowed: Bool) {
            self.allowed = allowed
        }

        func attempt(_: UUID?) -> Bool {
            self.attempts += 1
            return self.allowed
        }
    }

    private final class CancellationHopProbe: @unchecked Sendable {
        private let lock = NSLock()
        private var pending: [@MainActor @Sendable () -> Void] = []

        var pendingCount: Int {
            self.lock.withLock { self.pending.count }
        }

        func schedule(_ operation: @escaping @MainActor @Sendable () -> Void) {
            self.lock.withLock { self.pending.append(operation) }
        }

        @MainActor
        func runAll() {
            let operations = self.lock.withLock {
                let pending = self.pending
                self.pending.removeAll()
                return pending
            }
            for operation in operations {
                operation()
            }
        }
    }

    @MainActor
    private final class ActionTaskBox {
        var task: Task<OpenClawComputerActResult, Error>?
    }

    private func isLifecycleChanged(_ error: Error?) -> Bool {
        guard let error = error as? ComputerActionService.ComputerActionError else { return false }
        if case .lifecycleChanged = error {
            return true
        }
        return false
    }

    private func unsupportedAction(_ error: Error?) -> OpenClawComputerAction? {
        guard let error = error as? ComputerActionService.ComputerActionError else { return nil }
        if case let .unsupportedAction(action) = error {
            return action
        }
        return nil
    }

    private func validationError(
        _ operation: () throws -> Void) -> ComputerActionService.ComputerActionError?
    {
        do {
            try operation()
            return nil
        } catch let error as ComputerActionService.ComputerActionError {
            return error
        } catch {
            return nil
        }
    }

    @Test func `capture grant distinguishes a stale accessibility grant`() {
        let permissions = ComputerControlPermissionSnapshot(
            accessibility: .missing,
            postEvent: .granted,
            screenCapture: .granted)

        #expect(permissions.inputAccess == .accessibilityGrantMayBeStale)
        let error = self.validationError {
            try ComputerActionService.validateInputPermissions(permissions)
        }
        if case .some(.accessibilityGrantMayBeStale) = error {} else {
            Issue.record("expected stale Accessibility error, got \(String(describing: error))")
        }
    }

    @Test func `missing accessibility and capture is a plain missing permission`() {
        let permissions = ComputerControlPermissionSnapshot(
            accessibility: .missing,
            postEvent: .granted,
            screenCapture: .missing)

        #expect(permissions.inputAccess == .accessibilityMissing)
        let error = self.validationError {
            try ComputerActionService.validateInputPermissions(permissions)
        }
        if case .some(.accessibilityNotTrusted) = error {} else {
            Issue.record("expected missing Accessibility error, got \(String(describing: error))")
        }
    }

    @Test func `post event denial remains distinct from accessibility denial`() {
        let permissions = ComputerControlPermissionSnapshot(
            accessibility: .granted,
            postEvent: .missing,
            screenCapture: .granted)

        #expect(permissions.inputAccess == .postEventMissing)
        #expect(throws: ComputerActionService.ComputerActionError.self) {
            try ComputerActionService.validateInputPermissions(permissions)
        }
    }

    @Test func `coordinate input requires the current display frame identity`() throws {
        let currentFrameId = "display-frame:v1:current"
        let missing = OpenClawComputerActParams(
            action: .leftClick,
            x: 1,
            y: 2,
            refWidth: 1280)
        let missingError = self.validationError {
            try ComputerScreenActionExecutor.validateDisplayFrame(missing, currentFrameId: currentFrameId)
        }
        if case .some(.missingDisplayFrameId) = missingError {} else {
            Issue.record("expected missingDisplayFrameId")
        }

        let stale = OpenClawComputerActParams(
            action: .leftClick,
            displayFrameId: "display-frame:v1:stale",
            x: 1,
            y: 2,
            refWidth: 1280)
        let staleError = self.validationError {
            try ComputerScreenActionExecutor.validateDisplayFrame(stale, currentFrameId: currentFrameId)
        }
        if case .some(.displayFrameChanged) = staleError {} else {
            Issue.record("expected displayFrameChanged")
        }

        let current = OpenClawComputerActParams(
            action: .leftClick,
            displayFrameId: currentFrameId,
            x: 1,
            y: 2,
            refWidth: 1280)
        try ComputerScreenActionExecutor.validateDisplayFrame(current, currentFrameId: currentFrameId)

        let missingScale = OpenClawComputerActParams(
            action: .leftClick,
            displayFrameId: currentFrameId,
            x: 1,
            y: 2)
        let missingScaleError = self.validationError {
            try ComputerScreenActionExecutor.validateDisplayFrame(
                missingScale,
                currentFrameId: currentFrameId)
        }
        if case .some(.invalidReferenceWidth) = missingScaleError {} else {
            Issue.record("expected invalidReferenceWidth")
        }

        let display = OpenClawComputerDisplayGeometry(
            originX: 0,
            originY: 0,
            widthPoints: 1280,
            heightPoints: 800)
        let screenshotFrameId = OpenClawComputerInputGeometry.displayFrameId(
            displayID: 1,
            sourceWidth: 2560,
            sourceHeight: 1600,
            referenceWidth: 1280,
            display: display)
        let mismatchedScaleFrameId = OpenClawComputerInputGeometry.displayFrameId(
            displayID: 1,
            sourceWidth: 2560,
            sourceHeight: 1600,
            referenceWidth: 640,
            display: display)
        let mismatchedScale = OpenClawComputerActParams(
            action: .leftClick,
            displayFrameId: screenshotFrameId,
            x: 1,
            y: 2,
            refWidth: 640)
        let mismatchedScaleError = self.validationError {
            try ComputerScreenActionExecutor.validateDisplayFrame(
                mismatchedScale,
                currentFrameId: mismatchedScaleFrameId)
        }
        if case .some(.displayFrameChanged) = mismatchedScaleError {} else {
            Issue.record("expected displayFrameChanged for mismatched refWidth")
        }

        // Cursor-relative/keyboard actions do not consume screenshot coordinates.
        let keyboard = OpenClawComputerActParams(action: .type, text: "hello")
        try ComputerScreenActionExecutor.validateDisplayFrame(keyboard, currentFrameId: currentFrameId)
    }

    @Test func `cursor-relative input stays inside the selected display`() throws {
        let display = OpenClawComputerDisplayGeometry(
            originX: 100,
            originY: -50,
            widthPoints: 800,
            heightPoints: 600)
        #expect(try ComputerScreenActionExecutor.validatedCurrentCursorPoint(
            CGPoint(x: 100, y: -50),
            display: display) == CGPoint(x: 100, y: -50))
        #expect(throws: ComputerActionService.ComputerActionError.self) {
            try ComputerScreenActionExecutor.validatedCurrentCursorPoint(
                CGPoint(x: 99, y: 0),
                display: display)
        }
        #expect(throws: ComputerActionService.ComputerActionError.self) {
            try ComputerScreenActionExecutor.validatedCurrentCursorPoint(nil, display: display)
        }
    }

    @Test func `integrated drag and duplicate down are rejected during a split hold`() throws {
        #expect(throws: ComputerActionService.ComputerActionError.self) {
            try ComputerScreenActionExecutor.validateHeldButtonTransition(
                action: .leftClickDrag,
                leftButtonDown: true)
        }
        #expect(throws: ComputerActionService.ComputerActionError.self) {
            try ComputerScreenActionExecutor.validateHeldButtonTransition(
                action: .leftMouseDown,
                leftButtonDown: true)
        }
        #expect(throws: ComputerActionService.ComputerActionError.self) {
            try ComputerScreenActionExecutor.validateHeldButtonTransition(
                action: .doubleClick,
                leftButtonDown: true)
        }
        try ComputerScreenActionExecutor.validateHeldButtonTransition(
            action: .leftMouseUp,
            leftButtonDown: true)
    }

    @Test func `left mouse up requires a service owned split hold`() throws {
        #expect(throws: ComputerActionService.ComputerActionError.self) {
            try ComputerScreenActionExecutor.validateHeldButtonTransition(
                action: .leftMouseUp,
                leftButtonDown: false)
        }
        try ComputerScreenActionExecutor.validateHeldButtonTransition(
            action: .leftMouseDown,
            leftButtonDown: false)
        try ComputerScreenActionExecutor.validateHeldButtonTransition(
            action: .leftMouseUp,
            leftButtonDown: true)
    }

    @Test(arguments: [false, true])
    func `input release retries event creation failure before returning`(wholeRoute: Bool) async {
        let scope = UUID()
        let flags: CGEventFlags = [.maskCommand, .maskShift]
        var attempts = 0
        var postedFlags: [CGEventFlags] = []
        let screen = ComputerScreenActionExecutor { down, _, eventFlags in
            #expect(!down)
            attempts += 1
            postedFlags.append(eventFlags)
            if attempts == 1 {
                throw ComputerActionService.ComputerActionError.eventCreationFailed
            }
        }
        let service = ComputerActionService(screen: screen)
        screen.holdLeftButtonForTesting(flags: flags, inputScopeId: scope)

        if wholeRoute {
            await service.releaseHeldInput(lifecycleGeneration: 1)
        } else {
            await service.releaseHeldInput(inputScopeId: scope)
        }

        #expect(!screen.isLeftButtonDownForTesting)
        #expect(screen.heldButtonFlagsForTesting.isEmpty)
        #expect(!screen.buttonWatchdogArmedForTesting)
        #expect(attempts == 2)
        #expect(postedFlags == [flags, flags])
    }

    @Test func `watchdog release retains ownership and rearms after post failure`() {
        let flags: CGEventFlags = [.maskAlternate]
        var attempts = 0
        let screen = ComputerScreenActionExecutor { down, _, eventFlags in
            #expect(!down)
            #expect(eventFlags == flags)
            attempts += 1
            if attempts == 1 {
                throw SyntheticPostError.failed
            }
        }
        screen.holdLeftButtonForTesting(flags: flags)

        screen.fireButtonWatchdogForTesting()

        #expect(screen.isLeftButtonDownForTesting)
        #expect(screen.heldButtonFlagsForTesting == flags)
        #expect(screen.buttonWatchdogArmedForTesting)

        screen.fireButtonWatchdogForTesting()

        #expect(!screen.isLeftButtonDownForTesting)
        #expect(screen.heldButtonFlagsForTesting.isEmpty)
        #expect(!screen.buttonWatchdogArmedForTesting)
        #expect(attempts == 2)
    }

    @Test func `closing a different execution preserves the owned mouse button`() async throws {
        let owner = UUID()
        let other = UUID()
        var posted: [Bool] = []
        let screen = ComputerScreenActionExecutor { down, _, _ in posted.append(down) }
        let service = ComputerActionService(screen: screen)
        try screen.pressLeftButton(at: .zero, flags: [.maskShift], inputScopeId: owner)

        await service.releaseHeldInput(inputScopeId: other)
        #expect(screen.isLeftButtonDownForTesting)
        #expect(screen.heldButtonFlagsForTesting == [.maskShift])
        #expect(posted == [true])

        await service.releaseHeldInput(inputScopeId: owner)
        #expect(!screen.isLeftButtonDownForTesting)
        #expect(posted == [true, false])
    }

    @Test(arguments: [false, true])
    func `typing cancellation releases only its execution input`(closeExecution: Bool) async throws {
        let owner = UUID()
        let other = UUID()
        let started = AsyncSignal()
        let resume = AsyncSignal()
        var mouseEvents: [Bool] = []
        var textEvents: [Character] = []
        var releases: [UUID?] = []
        let screen = ComputerScreenActionExecutor(
            mouseButtonEventPoster: { down, _, _ in mouseEvents.append(down) },
            textGraphemePoster: { grapheme in
                textEvents.append(grapheme)
                await started.signal()
                await resume.wait()
            })
        let queue = ComputerActionExecutionQueue(onInputRelease: { scope in
            releases.append(scope)
            return screen.releaseCurrentHeldButton(inputScopeId: scope)
        })
        try screen.pressLeftButton(at: .zero, flags: [], inputScopeId: owner)
        let typing = Task { @MainActor in
            try await queue.perform(
                OpenClawComputerActParams(action: .type, text: "AB"),
                lifecycleGeneration: 0,
                inputScopeId: other)
            { _, generation in
                try await screen.typeText("AB") { try queue.checkExecutionAllowed(lifecycleGeneration: generation) }
                return OpenClawComputerActResult(ok: true)
            }
        }
        await started.wait()
        let closing: Task<Void, Never>?
        if closeExecution {
            closing = Task { @MainActor in await queue.releaseHeldInput(inputScopeId: other) }
        } else {
            closing = nil
            typing.cancel()
        }
        while releases.isEmpty {
            await Task.yield()
        }
        #expect(screen.isLeftButtonDownForTesting)
        #expect(mouseEvents == [true])
        await resume.signal()
        do {
            _ = try await typing.value
            Issue.record("cancelled typing unexpectedly completed")
        } catch {
            #expect(error is CancellationError)
        }
        await closing?.value
        #expect(textEvents == ["A"])
        #expect(releases.allSatisfy { $0 == other })
        #expect(screen.isLeftButtonDownForTesting)
        await queue.releaseHeldInput(inputScopeId: owner)
        #expect(mouseEvents == [true, false])
    }

    @Test(arguments: [false, true])
    func `scope release preserves sibling queue while route release cancels all`(wholeRoute: Bool) async throws {
        let owner = UUID()
        let sibling = UUID()
        let probe = ActionProbe()
        var releases: [UUID?] = []
        let queue = ComputerActionExecutionQueue(onInputRelease: { releases.append($0)
            return true
        })
        let first = Task { @MainActor in
            try await queue.perform(
                OpenClawComputerActParams(action: .type, x: 1),
                lifecycleGeneration: 0,
                inputScopeId: owner,
                operation: probe.perform)
        }
        await probe.firstStarted.wait()
        let other = Task { @MainActor in
            try await queue.perform(
                OpenClawComputerActParams(action: .type, x: 2),
                lifecycleGeneration: 0,
                inputScopeId: sibling,
                operation: probe.perform)
        }
        let queuedOwner = Task { @MainActor in
            try await queue.perform(
                OpenClawComputerActParams(action: .type, x: 3),
                lifecycleGeneration: 0,
                inputScopeId: owner,
                operation: probe.perform)
        }
        while queue.pendingActionCountForTesting != 2 {
            await Task.yield()
        }
        let release = Task { @MainActor in
            if wholeRoute {
                await queue.releaseHeldInput(lifecycleGeneration: 1)
            } else {
                await queue.releaseHeldInput(inputScopeId: owner)
            }
        }
        while releases.isEmpty {
            await Task.yield()
        }
        #expect(queue.pendingActionCountForTesting == (wholeRoute ? 0 : 1))
        await probe.releaseFirst.signal()
        await release.value
        for task in [first, queuedOwner] {
            do {
                _ = try await task.value
                Issue.record("retired execution unexpectedly completed")
            } catch {
                #expect(wholeRoute ? self.isLifecycleChanged(error) : error is CancellationError)
            }
        }
        if wholeRoute {
            do {
                _ = try await other.value
                Issue.record("retired route unexpectedly completed sibling")
            } catch {
                #expect(self.isLifecycleChanged(error))
            }
        } else {
            _ = try await other.value
        }
        #expect(probe.enteredActionIDs == (wholeRoute ? [1] : [1, 2]))
    }

    @Test func `failed explicit release retains added modifiers for watchdog retry`() {
        let heldFlags: CGEventFlags = [.maskAlternate]
        let releaseFlags: CGEventFlags = [.maskShift]
        let expectedFlags = heldFlags.union(releaseFlags)
        var attempts = 0
        var postedFlags: [CGEventFlags] = []
        let screen = ComputerScreenActionExecutor { down, _, eventFlags in
            #expect(!down)
            attempts += 1
            postedFlags.append(eventFlags)
            if attempts == 1 {
                throw SyntheticPostError.failed
            }
        }
        screen.holdLeftButtonForTesting(flags: heldFlags)

        #expect(throws: SyntheticPostError.self) {
            try screen.releaseHeldButtonForTesting(additionalFlags: releaseFlags)
        }

        #expect(screen.isLeftButtonDownForTesting)
        #expect(screen.heldButtonFlagsForTesting == expectedFlags)
        #expect(screen.buttonWatchdogArmedForTesting)

        screen.fireButtonWatchdogForTesting()

        #expect(!screen.isLeftButtonDownForTesting)
        #expect(screen.heldButtonFlagsForTesting.isEmpty)
        #expect(!screen.buttonWatchdogArmedForTesting)
        #expect(attempts == 2)
        #expect(postedFlags == [expectedFlags, expectedFlags])
    }

    @Test func `computer actions execute in FIFO order without overlap`() async throws {
        let probe = ActionProbe()
        let queue = ComputerActionExecutionQueue(onInputRelease: { _ in true })
        let firstParams = OpenClawComputerActParams(action: .leftClick, x: 1, y: 0, refWidth: 1280)
        let secondParams = OpenClawComputerActParams(action: .leftClick, x: 2, y: 0, refWidth: 1280)

        let first = Task { @MainActor in
            try await queue.perform(firstParams, lifecycleGeneration: 0, operation: probe.perform)
        }
        await probe.firstStarted.wait()
        let second = Task { @MainActor in
            try await queue.perform(secondParams, lifecycleGeneration: 0, operation: probe.perform)
        }
        while queue.pendingActionCountForTesting != 1 {
            await Task.yield()
        }

        #expect(probe.enteredActionIDs == [1])
        #expect(probe.maximumActiveActionCount == 1)
        await probe.releaseFirst.signal()
        _ = try await first.value
        _ = try await second.value

        #expect(probe.enteredActionIDs == [1, 2])
        #expect(probe.maximumActiveActionCount == 1)
    }

    @Test func `window authority rejects a result after lifecycle revocation`() async {
        let service = ComputerWindowActionExecutor()
        var checks = 0
        let outcomeError: Error?
        do {
            _ = try await service.perform(
                OpenClawComputerActParams(action: .getCursorPosition),
                lifecycleGeneration: 0,
                checkExecutionAllowed: {
                    checks += 1
                    if checks > 1 {
                        throw ComputerActionService.ComputerActionError.lifecycleChanged
                    }
                })
            outcomeError = nil
        } catch {
            outcomeError = error
        }

        #expect(self.isLifecycleChanged(outcomeError))
        #expect(checks == 2)
    }

    @Test func `execution authority revalidates after awaited preparation`() async {
        let started = AsyncSignal()
        let resume = AsyncSignal()
        let releaseProbe = LifecycleReleaseProbe(allowed: true)
        let authority = ComputerActionExecutionAuthority {
            guard releaseProbe.allowed else {
                throw ComputerActionService.ComputerActionError.lifecycleChanged
            }
        }
        let operation = Task { @MainActor in
            try await authority.run {
                await started.signal()
                await resume.wait()
                return true
            }
        }
        await started.wait()
        releaseProbe.allowed = false
        await resume.signal()

        let outcomeError: Error?
        do {
            _ = try await operation.value
            outcomeError = nil
        } catch {
            outcomeError = error
        }
        #expect(self.isLifecycleChanged(outcomeError))
    }

    @Test func `window executor rejects foreground accessibility-only actions`() async {
        let service = ComputerWindowActionExecutor()
        for action in [OpenClawComputerAction.setValue, .invokeMenu] {
            let outcomeError: Error?
            do {
                _ = try await service.perform(
                    OpenClawComputerActParams(action: action, deliveryMode: .foreground),
                    lifecycleGeneration: 0,
                    checkExecutionAllowed: {})
                outcomeError = nil
            } catch {
                outcomeError = error
            }
            #expect(self.unsupportedAction(outcomeError) == action)
        }
    }

    @Test func `cancelled queued action never executes`() async throws {
        let probe = ActionProbe()
        let queue = ComputerActionExecutionQueue(onInputRelease: { _ in true })
        let firstParams = OpenClawComputerActParams(action: .leftClick, x: 1, y: 0, refWidth: 1280)
        let cancelledParams = OpenClawComputerActParams(action: .leftClick, x: 2, y: 0, refWidth: 1280)

        let first = Task { @MainActor in
            try await queue.perform(firstParams, lifecycleGeneration: 0, operation: probe.perform)
        }
        await probe.firstStarted.wait()
        let cancelled = Task { @MainActor in
            try await queue.perform(cancelledParams, lifecycleGeneration: 0, operation: probe.perform)
        }
        while queue.pendingActionCountForTesting != 1 {
            await Task.yield()
        }

        cancelled.cancel()
        let cancellationError: Error?
        do {
            _ = try await cancelled.value
            cancellationError = nil
        } catch {
            cancellationError = error
        }
        #expect(cancellationError is CancellationError)
        #expect(probe.enteredActionIDs == [1])

        await probe.releaseFirst.signal()
        _ = try await first.value
        #expect(probe.enteredActionIDs == [1])
    }

    @Test func `cancelled active action releases held input before it settles`() async {
        let probe = ActionProbe()
        let releaseProbe = LifecycleReleaseProbe(allowed: true)
        let queue = ComputerActionExecutionQueue(onInputRelease: releaseProbe.attempt)
        let params = OpenClawComputerActParams(action: .leftMouseDown, x: 1, y: 0, refWidth: 1280)
        let action = Task { @MainActor in
            try await queue.perform(params, lifecycleGeneration: 0, operation: probe.perform)
        }
        await probe.firstStarted.wait()

        action.cancel()
        while releaseProbe.attempts == 0 {
            await Task.yield()
        }
        #expect(releaseProbe.attempts == 1)
        await probe.releaseFirst.signal()
        _ = try? await action.value
        #expect(releaseProbe.attempts == 2)
    }

    @Test func `cancellation retries failed release before its main actor hop`() async {
        let cancellationHop = CancellationHopProbe()
        var releaseAttempts = 0
        let queue = ComputerActionExecutionQueue(
            onInputRelease: { _ in
                releaseAttempts += 1
                return releaseAttempts >= 2
            },
            scheduleCancellationHop: cancellationHop.schedule)
        let taskBox = ActionTaskBox()
        let params = OpenClawComputerActParams(
            action: .leftMouseDown,
            x: 1,
            y: 0,
            refWidth: 1280)
        let action = Task { @MainActor in
            try await queue.perform(params, lifecycleGeneration: 0) { _, _ in
                taskBox.task?.cancel()
                return OpenClawComputerActResult(ok: true)
            }
        }
        taskBox.task = action

        let cancellationError: Error?
        do {
            _ = try await action.value
            cancellationError = nil
        } catch {
            cancellationError = error
        }

        #expect(cancellationError is CancellationError)
        #expect(cancellationHop.pendingCount == 1)
        #expect(releaseAttempts == 2)
        cancellationHop.runAll()
        #expect(cancellationHop.pendingCount == 0)
        #expect(releaseAttempts == 2)
    }
}

extension ComputerActionServiceTests {
    @Test func `typing posts exactly one event pair per Swift grapheme`() async throws {
        var posted: [Character] = []
        let service = ComputerActionService(
            screen: ComputerScreenActionExecutor(textGraphemePoster: { posted.append($0) }))
        let text = "A👨‍👩‍👧‍👦e\u{301}\n\t"

        _ = try await service.typeTextForTesting(text)

        #expect(posted == Array(text))
    }

    @Test func `caller cancellation stops typing before the next grapheme`() async {
        let firstPosted = AsyncSignal()
        let resumePoster = AsyncSignal()
        var posted: [Character] = []
        let service = ComputerActionService(screen: ComputerScreenActionExecutor(
            textGraphemePoster: { grapheme in
                posted.append(grapheme)
                guard posted.count == 1 else { return }
                await firstPosted.signal()
                await resumePoster.wait()
            }))
        let action = Task { @MainActor in
            try await service.typeTextForTesting("A👨‍👩‍👧‍👦B")
        }
        await firstPosted.wait()

        action.cancel()
        await resumePoster.signal()

        let cancellationError: Error?
        do {
            _ = try await action.value
            cancellationError = nil
        } catch {
            cancellationError = error
        }
        #expect(cancellationError is CancellationError)
        #expect(posted == ["A"])
    }

    @Test func `lifecycle replacement stops typing before the next grapheme`() async {
        let firstPosted = AsyncSignal()
        let resumePoster = AsyncSignal()
        var posted: [Character] = []
        let service = ComputerActionService(screen: ComputerScreenActionExecutor(
            textGraphemePoster: { grapheme in
                posted.append(grapheme)
                guard posted.count == 1 else { return }
                await firstPosted.signal()
                await resumePoster.wait()
            }))
        let action = Task { @MainActor in
            try await service.typeTextForTesting("A👨‍👩‍👧‍👦B")
        }
        await firstPosted.wait()

        let release = Task { @MainActor in
            await service.releaseHeldInput(lifecycleGeneration: 1)
        }
        while service.lifecycleGenerationForTesting != 1 {
            await Task.yield()
        }
        await resumePoster.signal()
        await release.value

        let lifecycleError: Error?
        do {
            _ = try await action.value
            lifecycleError = nil
        } catch {
            lifecycleError = error
        }
        #expect(self.isLifecycleChanged(lifecycleError))
        #expect(posted == ["A"])
    }

    @Test func `new lifecycle generation cancels old work before fresh action`() async throws {
        let probe = ActionProbe()
        let releaseProbe = LifecycleReleaseProbe(allowed: true)
        let queue = ComputerActionExecutionQueue(onInputRelease: releaseProbe.attempt)
        let oldParams = OpenClawComputerActParams(action: .leftClick, x: 1, y: 0, refWidth: 1280)
        let freshParams = OpenClawComputerActParams(action: .leftClick, x: 2, y: 0, refWidth: 1280)

        let old = Task { @MainActor in
            try await queue.perform(oldParams, lifecycleGeneration: 0, operation: probe.perform)
        }
        await probe.firstStarted.wait()
        let release = Task { @MainActor in
            await queue.releaseHeldInput(lifecycleGeneration: 1)
        }
        await Task.yield()
        #expect(releaseProbe.attempts == 1)
        await probe.releaseFirst.signal()
        await release.value
        #expect(releaseProbe.attempts == 2)

        let oldError: Error?
        do {
            _ = try await old.value
            oldError = nil
        } catch {
            oldError = error
        }
        #expect(self.isLifecycleChanged(oldError))

        _ = try await queue.perform(
            freshParams,
            lifecycleGeneration: 1,
            operation: probe.perform)
        #expect(probe.enteredActionIDs == [1, 2])

        let staleError: Error?
        do {
            _ = try await queue.perform(
                oldParams,
                lifecycleGeneration: 0,
                operation: probe.perform)
            staleError = nil
        } catch {
            staleError = error
        }
        #expect(self.isLifecycleChanged(staleError))
        #expect(probe.enteredActionIDs == [1, 2])
    }

    @Test func `failed lifecycle mouse up blocks newer generation until retry succeeds`() async throws {
        let probe = ActionProbe()
        let releaseProbe = LifecycleReleaseProbe(allowed: false)
        let queue = ComputerActionExecutionQueue(onInputRelease: releaseProbe.attempt)
        let params = OpenClawComputerActParams(action: .type, x: 2, y: 0, refWidth: 1280)

        let action = Task { @MainActor in
            try await queue.perform(
                params,
                lifecycleGeneration: 1,
                operation: probe.perform)
        }
        while releaseProbe.attempts < 2 {
            await Task.yield()
        }
        #expect(probe.enteredActionIDs.isEmpty)

        releaseProbe.allowed = true
        _ = try await action.value

        #expect(releaseProbe.attempts >= 3)
        #expect(probe.enteredActionIDs == [2])
    }

    @Test func `raw click preconstructs up before posting down`() throws {
        var factoryCalls = 0
        var postCount = 0
        let screen = ComputerScreenActionExecutor(
            mouseEventFactory: { type, point, button, _, _ in
                factoryCalls += 1
                if factoryCalls == 2 {
                    throw SyntheticPostError.failed
                }
                guard let event = CGEvent(
                    mouseEventSource: nil,
                    mouseType: type,
                    mouseCursorPosition: point,
                    mouseButton: button)
                else { throw SyntheticPostError.failed }
                return event
            },
            mouseEventPoster: { _ in postCount += 1 })

        #expect(throws: SyntheticPostError.self) {
            try screen.rawClickForTesting()
        }
        #expect(factoryCalls == 2)
        #expect(postCount == 0)
    }

    @Test func `raw drag posts release after a move failure`() async {
        var eventTypes: [ObjectIdentifier: CGEventType] = [:]
        var postedTypes: [CGEventType] = []
        var failedMove = false
        let screen = ComputerScreenActionExecutor(
            mouseEventFactory: { type, point, button, _, _ in
                guard let event = CGEvent(
                    mouseEventSource: nil,
                    mouseType: type,
                    mouseCursorPosition: point,
                    mouseButton: button)
                else { throw SyntheticPostError.failed }
                eventTypes[ObjectIdentifier(event)] = type
                return event
            },
            mouseEventPoster: { event in
                let type = eventTypes[ObjectIdentifier(event)]
                if let type { postedTypes.append(type) }
                if type == .leftMouseDragged, !failedMove {
                    failedMove = true
                    throw SyntheticPostError.failed
                }
            })

        do {
            try await screen.rawDrag(
                from: .zero,
                to: CGPoint(x: 24, y: 24),
                flags: [],
                checkExecutionAllowed: {})
            Issue.record("raw drag unexpectedly succeeded")
        } catch is SyntheticPostError {
            // Expected injected move failure.
        } catch {
            Issue.record("unexpected error: \(error)")
        }

        #expect(postedTypes.first == .leftMouseDown)
        #expect(postedTypes.contains(.leftMouseDragged))
        #expect(postedTypes.last == .leftMouseUp)
    }

    @Test func `screen recording refuses pending approvals and discards interrupted captures`() throws {
        let approvals = ApprovalPromptState()
        let source = UUID()
        let generation = try approvals.beginScreenRecording()
        try approvals.validateScreenRecording(generation)
        approvals.setPending(true, source: source)
        #expect(throws: (any Error).self) { try approvals.beginScreenRecording() }
        #expect(throws: (any Error).self) { try approvals.validateScreenRecording(generation) }
        approvals.setPending(false, source: source)
        #expect(throws: (any Error).self) { try approvals.validateScreenRecording(generation) }
        let next = try approvals.beginScreenRecording()
        try approvals.validateScreenRecording(next)
    }

    @Test func `raw drag stops and releases when an approval becomes pending`() async {
        let approvals = ApprovalPromptState()
        let prompt = UUID()
        var postedTypes: [CGEventType] = []
        let screen = ComputerScreenActionExecutor(mouseEventPoster: { event in
            postedTypes.append(event.type)
            if event.type == .leftMouseDown {
                approvals.setPending(true, source: prompt)
            } else if event.type == .leftMouseDragged {
                throw SyntheticPostError.failed
            }
        })

        do {
            try await screen.rawDrag(from: .zero, to: CGPoint(x: 24, y: 24), flags: []) {
                try approvals.checkComputerAction(.leftClickDrag)
            }
            Issue.record("Expected approval refusal")
        } catch let ComputerActionService.ComputerActionError.refused(message) {
            #expect(message == "A human approval prompt is open on this Mac; wait for the user to answer it")
        } catch {
            Issue.record("unexpected error: \(error)")
        }

        #expect(postedTypes == [.leftMouseDown, .leftMouseUp])
    }

    @Test func `raw drag posts release when cancelled between moves`() async {
        var eventTypes: [ObjectIdentifier: CGEventType] = [:]
        var postedTypes: [CGEventType] = []
        let screen = ComputerScreenActionExecutor(
            mouseEventFactory: { type, point, button, _, _ in
                guard let event = CGEvent(
                    mouseEventSource: nil,
                    mouseType: type,
                    mouseCursorPosition: point,
                    mouseButton: button)
                else { throw SyntheticPostError.failed }
                eventTypes[ObjectIdentifier(event)] = type
                return event
            },
            mouseEventPoster: { event in
                if let type = eventTypes[ObjectIdentifier(event)] {
                    postedTypes.append(type)
                }
            })

        let drag = Task { @MainActor in
            try await screen.rawDrag(
                from: .zero,
                to: CGPoint(x: 24, y: 24),
                flags: [],
                checkExecutionAllowed: {})
        }
        while !postedTypes.contains(.leftMouseDragged) {
            await Task.yield()
        }
        drag.cancel()
        _ = try? await drag.value

        #expect(postedTypes.first == .leftMouseDown)
        #expect(postedTypes.last == .leftMouseUp)
    }
}
