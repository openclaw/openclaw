import XCTest

extension OpenClawSnapshotUITests {
    func testLiveGatewayCameraSharingControls() throws {
        let environment = ProcessInfo.processInfo.environment
        try XCTSkipUnless(
            environment["OPENCLAW_IOS_LIVE_CAMERA"] == "1",
            "Requires an unlocked physical iPhone, an isolated TLS Gateway, and explicit live-camera opt-in")
        try XCTSkipIf(
            environment["SIMULATOR_UDID"] != nil,
            "A simulator does not prove live camera capture")
        try XCTSkipUnless(
            environment["OPENCLAW_IOS_LIVE_SETUP_CODE"]?.isEmpty == false,
            "Provide a fresh isolated-Gateway setup code through the test runner environment")

        let permissionMonitor = self.addUIInterruptionMonitor(withDescription: "Live camera permissions") { alert in
            Self.allowLiveCameraPermission(in: alert)
        }
        defer { self.removeUIInterruptionMonitor(permissionMonitor) }

        let app: XCUIApplication = if environment["OPENCLAW_IOS_LIVE_CAMERA_REUSE_PAIRING"] == "1" {
            self.relaunchConnectedLiveGatewayApp(initialTab: "chat", initialDestination: "chat")
        } else {
            try self.launchPairedLiveGatewayApp(initialTab: "chat", initialDestination: "chat")
        }
        let start = app.buttons["chat-realtime-control"].firstMatch
        XCTAssertTrue(start.wait(for: \.isHittable, toEqual: true, timeout: 15))
        self.attachLiveCameraScreen(app, named: "live-camera-before-call")
        start.tap()
        self.acceptLiveCameraPermissionIfPresented()

        let call = app.otherElements["talk-video-call"].firstMatch
        XCTAssertTrue(call.waitForExistence(timeout: 45))
        let voiceEnd = call.buttons["chat-end-talk"].firstMatch
        XCTAssertTrue(voiceEnd.wait(for: \.isHittable, toEqual: true, timeout: 15))
        let camera = app.buttons["talk-camera-toggle"].firstMatch
        XCTAssertTrue(
            camera.wait(for: \.isEnabled, toEqual: true, timeout: 45),
            "Live Talk must establish the direct WebRTC route before offering camera sharing")
        XCTAssertEqual(camera.label, "Share camera")
        let preview = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label == %@", "Live camera preview")).firstMatch
        XCTAssertFalse(preview.exists, "Starting Talk must leave the camera off")
        self.attachLiveCameraScreen(app, named: "live-camera-off")

        camera.tap()
        self.acceptLiveCameraPermissionIfPresented()
        XCTAssertTrue(call.waitForExistence(timeout: 15))
        let end = call.buttons["chat-end-talk"].firstMatch
        XCTAssertTrue(
            preview.waitForExistence(timeout: 60),
            "The real camera preview must appear after Live accepts video and camera capture starts")
        XCTAssertTrue(camera.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        XCTAssertEqual(camera.label, "Stop sharing camera")
        XCTAssertFalse(app.staticTexts["talk-camera-error"].exists)
        XCTAssertTrue(end.exists, "Video sharing must retain the voice conversation")
        self.attachLiveCameraScreen(app, named: "live-camera-sharing")
        print("OPENCLAW_LIVE_CAMERA_STAGE camera-sharing")

        let flip = app.buttons["talk-camera-switch"].firstMatch
        XCTAssertTrue(flip.wait(for: \.isHittable, toEqual: true, timeout: 15))
        flip.tap()
        XCTAssertTrue(camera.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        XCTAssertTrue(preview.exists)
        XCTAssertEqual(camera.label, "Stop sharing camera")
        XCTAssertFalse(app.staticTexts["talk-camera-error"].exists)
        self.attachLiveCameraControl(flip, named: "live-camera-switch-control")

        camera.tap()
        XCTAssertTrue(preview.waitForNonExistence(timeout: 15))
        XCTAssertEqual(camera.label, "Share camera")
        XCTAssertTrue(end.exists, "Stopping video must keep voice active")
        XCTAssertTrue(app.buttons["chat-talk-microphone"].exists)
        self.attachLiveCameraScreen(app, named: "live-camera-stopped-voice-active")
        let microphone = call.buttons["chat-talk-microphone"].firstMatch
        let muteLabel = microphone.label
        microphone.tap()
        XCTAssertTrue(microphone.wait(
            for: \.label,
            toEqual: muteLabel == "Mute microphone" ? "Unmute microphone" : "Mute microphone",
            timeout: 5))
        microphone.tap()
        XCTAssertTrue(microphone.wait(for: \.label, toEqual: muteLabel, timeout: 5))
        let speaker = call.buttons["talk-video-speaker"].firstMatch
        let speakerLabel = speaker.label
        speaker.tap()
        XCTAssertTrue(speaker.wait(
            for: \.label,
            toEqual: speakerLabel == "Turn speaker off" ? "Turn speaker on" : "Turn speaker off",
            timeout: 5))
        speaker.tap()
        XCTAssertTrue(speaker.wait(for: \.label, toEqual: speakerLabel, timeout: 5))
        call.buttons["talk-video-show-chat"].tap()
        XCTAssertTrue(call.waitForNonExistence(timeout: 10))
        XCTAssertFalse(camera.exists, "Chat must not offer camera controls")
        let returnToCall = app.buttons["chat-show-talk"].firstMatch
        XCTAssertTrue(returnToCall.wait(for: \.isHittable, toEqual: true, timeout: 10))
        returnToCall.tap()
        XCTAssertTrue(call.waitForExistence(timeout: 10))
        XCTAssertTrue(call.staticTexts["Camera off"].exists, "Returning to the call must preserve camera off")
        end.tap()
        XCTAssertTrue(camera.waitForNonExistence(timeout: 15))
        XCTAssertTrue(start.waitForExistence(timeout: 15))
        self.attachLiveCameraScreen(app, named: "live-camera-call-ended")
        print("OPENCLAW_LIVE_CAMERA_STAGE controls-complete")
    }

    func testLiveGatewayCameraCallLayout() throws {
        let environment = ProcessInfo.processInfo.environment
        try XCTSkipUnless(
            environment["OPENCLAW_IOS_LIVE_CAMERA_LAYOUT"] == "1",
            "Requires an isolated TLS Gateway and an explicit real-app call-layout run")
        #if !targetEnvironment(simulator)
        try XCTSkipUnless(
            environment["OPENCLAW_IOS_LIVE_CAMERA"] == "1",
            "Physical layout tests require the explicit live-camera capture opt-in")
        #endif
        try XCTSkipUnless(
            environment["OPENCLAW_IOS_LIVE_SETUP_CODE"]?.isEmpty == false,
            "Provide a fresh isolated-Gateway setup code through the test runner environment")
        let permissionMonitor = self
            .addUIInterruptionMonitor(withDescription: "Live call layout permissions") { alert in
                Self.allowLiveCameraPermission(in: alert)
            }
        defer { self.removeUIInterruptionMonitor(permissionMonitor) }
        let app: XCUIApplication = if environment["OPENCLAW_IOS_LIVE_CAMERA_REUSE_PAIRING"] == "1" {
            self.relaunchConnectedLiveGatewayApp(initialTab: "chat", initialDestination: "chat")
        } else {
            try self.launchPairedLiveGatewayApp(initialTab: "chat", initialDestination: "chat")
        }
        let start = app.buttons["chat-realtime-control"].firstMatch
        XCTAssertTrue(start.wait(for: \.isHittable, toEqual: true, timeout: 15))
        let identity = app.buttons["chat-agent-identity"].firstMatch
        let identityCenter = identity.frame.midX
        XCTAssertFalse(app.buttons["talk-camera-toggle"].exists)
        self.attachLiveCameraScreen(app, named: "live-call-layout-before")
        start.tap()
        self.acceptLiveCameraPermissionIfPresented()
        let call = app.otherElements["talk-video-call"].firstMatch
        XCTAssertTrue(call.waitForExistence(timeout: 45))
        let camera = call.buttons["talk-camera-toggle"].firstMatch
        XCTAssertTrue(camera.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        XCTAssertEqual(camera.label, "Share camera")
        XCTAssertTrue(call.staticTexts["Camera off"].exists)
        XCTAssertFalse(call.staticTexts["talk-camera-error"].exists)
        self.attachLiveCameraScreen(app, named: "live-call-layout-connected-camera-off")
        call.buttons["talk-video-show-chat"].tap()
        XCTAssertTrue(call.waitForNonExistence(timeout: 10))
        XCTAssertFalse(app.buttons["talk-camera-toggle"].exists)
        let returnToCall = app.buttons["chat-show-talk"].firstMatch
        XCTAssertTrue(returnToCall.wait(for: \.isHittable, toEqual: true, timeout: 10))
        XCTAssertEqual(identity.frame.midX, identityCenter, accuracy: 1, "The live call must not shift the Chat header")
        self.attachLiveCameraScreen(app, named: "live-call-layout-connected-chat")
        returnToCall.tap()
        XCTAssertTrue(call.waitForExistence(timeout: 10))
        XCTAssertTrue(call.staticTexts["Camera off"].exists)
        camera.tap()
        self.acceptLiveCameraPermissionIfPresented()
        let tile = call.descendants(matching: .any).matching(identifier: "talk-camera-tile").firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 10))
        XCTAssertGreaterThan(tile.frame.midX, app.frame.midX)
        XCTAssertGreaterThan(tile.frame.maxY, app.frame.height * 0.6)
        XCTAssertLessThan(tile.frame.width, app.frame.width * 0.5)
        XCTAssertTrue(call.staticTexts["talk-video-call-status"].exists)
        if environment["SIMULATOR_UDID"] != nil {
            XCTAssertTrue(call.staticTexts["Camera off"].waitForExistence(timeout: 60))
            XCTAssertTrue(call.staticTexts["talk-camera-error"].waitForExistence(timeout: 60))
        }
        XCTAssertLessThan(call.staticTexts["talk-video-call-status"].frame.maxY, tile.frame.minY)
        self.attachLiveCameraScreen(app, named: "live-call-layout-camera-state")
        let end = call.buttons["chat-end-talk"].firstMatch
        XCTAssertTrue(end.isHittable)
        end.tap()
        XCTAssertTrue(call.waitForNonExistence(timeout: 15))
        XCTAssertTrue(start.waitForExistence(timeout: 15))
        self.attachLiveCameraScreen(app, named: "live-call-layout-ended")
    }

    private func attachLiveCameraScreen(_ app: XCUIApplication, named name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        self.add(attachment)
    }

    private static func allowLiveCameraPermission(in alert: XCUIElement) -> Bool {
        let knownPermission = alert.staticTexts.matching(NSPredicate(
            format: "label CONTAINS[c] %@ OR label CONTAINS[c] %@ OR label CONTAINS[c] %@ OR label CONTAINS[c] %@",
            "camera",
            "microphone",
            "local network",
            "paste")).firstMatch
        guard knownPermission.exists else { return false }
        for title in ["Allow", "OK", "Allow Paste", "Allow While Using App"] {
            let button = alert.buttons[title].firstMatch
            if button.exists {
                button.tap()
                return true
            }
        }
        return false
    }

    func acceptLiveCameraPermissionIfPresented() {
        let systemAlert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        if systemAlert.waitForExistence(timeout: 3), Self.allowLiveCameraPermission(in: systemAlert) {
            XCTAssertTrue(systemAlert.waitForNonExistence(timeout: 5))
        } else if let appAlert = self.app?.alerts.firstMatch, appAlert.exists,
                  Self.allowLiveCameraPermission(in: appAlert)
        {
            XCTAssertTrue(appAlert.waitForNonExistence(timeout: 5))
        }
    }

    private func attachLiveCameraControl(_ control: XCUIElement, named name: String) {
        let attachment = XCTAttachment(screenshot: control.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        self.add(attachment)
    }
}
