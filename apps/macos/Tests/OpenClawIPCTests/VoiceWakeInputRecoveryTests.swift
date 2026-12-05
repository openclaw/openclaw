import Foundation
import os
import Testing
@testable import OpenClaw

@MainActor
struct VoiceWakeInputRecoveryTests {
    enum InputArrival: CaseIterable {
        case enabled
        case disabled
        case paused
    }

    @Test(arguments: InputArrival.allCases)
    func `input arrival retries only while voice wake can listen`(_ arrival: InputArrival) async throws {
        try await TestIsolation.withIsolatedState(defaults: [swabbleEnabledKey: false]) {
            let state = AppState(preview: true)
            state.swabbleEnabled = true
            let attempts = OSAllocatedUnfairLock(initialState: 0)
            let (notifications, notification) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
            defer { notification.finish() }
            let prepareForward: AppVoiceRuntime.PrepareForward = { _, _ in
                fatalError("Input recovery must not forward speech")
            }
            let forward: AppVoiceRuntime.Forward = { _ in
                fatalError("Input recovery must not forward speech")
            }
            let runtime = VoiceWakeRuntime(
                state: { state },
                sessions: VoiceSessionCoordinator(
                    overlay: VoiceWakeOverlayController(enableUI: false),
                    prepareForward: prepareForward,
                    forward: forward,
                    didDismiss: { _ in }),
                permissions: VoicePermissions(granted: { true }, ensure: { _ in true }),
                prepareForward: prepareForward,
                forward: forward,
                startCapture: { _, _, _ in
                    let count = attempts.withLock { count in
                        count += 1
                        return count
                    }
                    if count == 1 {
                        throw SpeechCaptureResources.InputUnavailable()
                    }
                },
                waitForInput: {
                    var iterator = notifications.makeAsyncIterator()
                    _ = await iterator.next()
                })

            await runtime.refresh(state: state)
            let recovery = await runtime.inputRecoveryTask
            let task = try #require(recovery)
            #expect(attempts.withLock { $0 } == 1)

            switch arrival {
            case .enabled:
                break
            case .disabled:
                state.swabbleEnabled = false
                await runtime.refresh(state: state)
            case .paused:
                await runtime.pauseForPushToTalk(lease: UUID())
            }

            notification.yield(())
            await task.value
            #expect(attempts.withLock { $0 } == (arrival == .enabled ? 2 : 1))
            #expect(await runtime.inputRecoveryTask == nil)
        }
    }
}
