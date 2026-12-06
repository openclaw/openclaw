import CoreAudio
import Foundation

@main enum BoundaryRecoveryDriver {
    private enum Scenario: String {
        case enabled
        case disabled
        case paused
    }

    @MainActor static func main() async {
        do {
            guard CommandLine.arguments.count == 2, let scenario = Scenario(rawValue: CommandLine.arguments[1]) else {
                throw TestFailure("Pass enabled, disabled, or paused")
            }
            try await Self.verify(scenario)
        } catch {
            let line = "FAIL: \(error.localizedDescription)\n"
            FileHandle.standardError.write(Data(line.utf8))
            Foundation.exit(1)
        }
    }

    @MainActor private static func verify(_ scenario: Scenario) async throws {
        let fixture = CoreAudioInputFixture.shared
        try self.require(
            AudioInputDeviceObserver.hasUsableDefaultInputDevice(),
            "The scripted default input is not usable")
        fixture.setInputHidden(true)

        // Check the external failure, independent of whether this revision
        // recognizes it as a condition that warrants recovery.
        let initialCapture = SpeechCaptureResources(mode: .voiceWake)
        do {
            try initialCapture.start(localeID: "en_US", onUpdate: { _ in })
            throw TestFailure("Capture unexpectedly started without input")
        } catch {
            try self.require(
                error.localizedDescription == "No usable audio input device available",
                "Initial capture did not reach the missing-input preflight")
        }
        initialCapture.stop()
        print("Production capture reported no usable input")

        let state = AppState()
        state.voiceWakeLocaleID = "en_US"
        let runtime = VoiceWakeRuntime(
            state: { state },
            sessions: VoiceSessionCoordinator(),
            permissions: VoicePermissions(),
            prepareForward: { text, _ in text },
            forward: { _ in .success(()) })
        await runtime.refresh(state: state)
        try self.require(fixture.snapshot().attempts == 0, "Runtime started listening with no input")
        // Wait for both the registration and the initial read after subscribe.
        // The four reads are the direct probe, runtime preflight, observer
        // startup log, and wait-loop recheck. The callback drives arrival.
        try await self.wait("missing-input startup did not subscribe and recheck") {
            fixture.snapshot().registered == 2 && fixture.maskedInputReadCount() >= 4
        }
        let listeners = fixture.snapshot().listeners
        let lease = UUID()
        switch scenario {
        case .enabled:
            break
        case .disabled:
            state.swabbleEnabled = false
            await runtime.refresh(state: state)
        case .paused:
            await runtime.pauseForPushToTalk(lease: lease)
        }

        if scenario != .enabled {
            try await self.wait("cancellation did not remove both Core Audio listeners") {
                fixture.snapshot().removed == 2
            }
        }
        fixture.setInputHidden(false)
        for listener in listeners where listener.selector == kAudioHardwarePropertyDefaultInputDevice {
            await listener.signal()
        }

        switch scenario {
        case .enabled:
            try await self.wait("input arrival did not start a fresh capture") { fixture.snapshot().attempts == 1 }
        case .disabled:
            try self.require(fixture.snapshot().attempts == 0, "Disabled Voice Wake restarted")
            state.swabbleEnabled = true
            await runtime.refresh(state: state)
        case .paused:
            try self.require(fixture.snapshot().attempts == 0, "Paused Voice Wake restarted")
            await runtime.resumeAfterPushToTalk(lease: lease)
        }
        let result = fixture.snapshot()
        try self.require(
            result.attempts == 1 && result.removed == 2 && result.listeners.isEmpty,
            "Expected one capture start total and two detached listeners")
        state.swabbleEnabled = false
        await runtime.refresh(state: state)

        if scenario == .enabled {
            print("PASS: input arrival started capture once and removed both Core Audio listeners")
        } else {
            print(
                "PASS: \(scenario.rawValue) cancelled both listeners; stale arrival left capture stopped until explicit resume")
        }
    }

    @MainActor private static func wait(_ failure: String, _ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(3)
        while !condition(), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        try self.require(condition(), failure)
    }

    private static func require(_ condition: Bool, _ message: String) throws {
        guard condition else { throw TestFailure(message) }
    }

    private struct TestFailure: LocalizedError {
        let errorDescription: String?

        init(_ message: String) {
            self.errorDescription = message
        }
    }
}
