import Foundation
import Observation
import Synchronization
import Testing
import UIKit
@testable import OpenClaw

@MainActor
@Suite(.serialized)
struct LiveActivityPreferenceTests {
    @Test func `disabled activities do not write an avatar`() throws {
        let defaults = UserDefaults.standard
        let previous = defaults.object(forKey: LiveActivityPreference.key)
        defaults.set(false, forKey: LiveActivityPreference.key)
        let manager = LiveActivityManager.shared
        manager.preferenceChanged()
        let directory = try #require(OpenClawActivityAvatarStore.directory)
        let agentID = UUID().uuidString
        defer {
            let files = (try? FileManager.default.contentsOfDirectory(
                at: directory, includingPropertiesForKeys: nil)) ?? []
            for file in files where file.lastPathComponent.hasPrefix(agentID) {
                try? FileManager.default.removeItem(at: file)
            }
            defaults.set(previous, forKey: LiveActivityPreference.key)
            manager.preferenceChanged()
        }
        let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { context in
            UIColor.black.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
        }
        manager.updateContext(nil, agentName: "Test agent", badge: "T", avatar: image, agentID: agentID)
        let files = (try? FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: nil)) ?? []
        let written = files.filter { $0.lastPathComponent.hasPrefix(agentID) }
        #expect(written.isEmpty)

        defaults.set(true, forKey: LiveActivityPreference.key)
        manager.preferenceChanged()
        manager.updateContext(nil, agentName: "Test agent", badge: "T", avatar: image, agentID: agentID)
        let enabledFiles = try FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: nil).filter { $0.lastPathComponent.hasPrefix(agentID) }
        #expect(enabledFiles.count == 1)
        #expect(manager.avatar === image)
    }

    @Test func `disabled coordinator does not read chat or voice producers`() {
        let defaults = UserDefaults.standard
        let previous = defaults.object(forKey: LiveActivityPreference.key)
        let previousHandler = OpenClawActivityIntentRouter.handler
        let previousProducerHandler = LiveActivityManager.shared.onPreferenceChange
        defaults.set(false, forKey: LiveActivityPreference.key)
        let manager = LiveActivityManager.shared
        manager.preferenceChanged()
        defer {
            defaults.set(previous, forKey: LiveActivityPreference.key)
            LiveActivityManager.shared.onPreferenceChange = previousProducerHandler
            manager.preferenceChanged()
            OpenClawActivityIntentRouter.handler = previousHandler
        }
        let talk = TalkModeManager(allowSimulatorCapture: true)
        let app = NodeAppModel(talkMode: talk, audioAdmissionInitiallyAllowed: false)
        let coordinator = LiveActivityCoordinator()
        let disabledReads = Mutex(0)
        withObservationTracking {
            coordinator.start(appModel: app)
        } onChange: {
            disabledReads.withLock { $0 += 1 }
        }
        #expect(OpenClawActivityIntentRouter.handler != nil)
        talk.isListening = true
        talk.micLevel = 0.4
        talk.isEnabled = true
        #expect(disabledReads.withLock { $0 } == 0)

        let enabledReads = Mutex(0)
        defaults.set(true, forKey: LiveActivityPreference.key)
        withObservationTracking {
            manager.preferenceChanged()
        } onChange: {
            enabledReads.withLock { $0 += 1 }
        }
        talk.isEnabled = false
        #expect(enabledReads.withLock { $0 } == 1)
        defaults.set(false, forKey: LiveActivityPreference.key)
        manager.preferenceChanged()
    }
}
