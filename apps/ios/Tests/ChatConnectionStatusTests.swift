import OpenClawKit
import SwiftUI
import Testing
import UIKit
@testable import OpenClaw
@testable import OpenClawChatUI

struct ChatConnectionStatusTests {
    private func problem(
        _ kind: GatewayConnectionProblem.Kind,
        owner: GatewayConnectionProblem.Owner = .gateway,
        retryable: Bool = false,
        pauseReconnect: Bool = true) -> GatewayConnectionProblem
    {
        GatewayConnectionProblem(
            kind: kind,
            owner: owner,
            title: "Title",
            message: "Message",
            retryable: retryable,
            pauseReconnect: pauseReconnect)
    }

    private var unreachableProblem: GatewayConnectionProblem {
        self.problem(.connectionRefused, owner: .network, retryable: true, pauseReconnect: false)
    }

    private func input(
        _ state: GatewayDisplayState,
        problem: GatewayConnectionProblem? = nil,
        approvalFailed: Bool = false,
        firstSetup: Bool = false) -> ChatConnectionStatus.Input
    {
        ChatConnectionStatus.Input(
            state: state,
            problem: problem,
            approvalFailedUnreachable: approvalFailed,
            isFirstSetup: firstSetup)
    }

    @Test
    func `the strip never says connected and leaves first setup to its card`() {
        #expect(ChatConnectionStatus.resolve(self.input(.connected)) == nil)
        #expect(ChatConnectionStatus.resolve(self.input(.connected, approvalFailed: true)) == nil)
        #expect(ChatConnectionStatus.resolve(self.input(.disconnected, firstSetup: true)) == nil)
    }

    @Test
    func `each connection state maps to one strip row`() {
        #expect(ChatConnectionStatus.resolve(self.input(.connecting)) == .reconnecting)
        // A network failure the app keeps retrying on its own is still waiting.
        #expect(ChatConnectionStatus.resolve(self.input(.error, problem: self.unreachableProblem)) == .reconnecting)
        #expect(ChatConnectionStatus.resolve(self.input(.disconnected)) == .notConnected)
    }

    @Test
    func `every Gateway problem shows in the strip, with its own recovery when the strip has one`() {
        let token = self.problem(.gatewayAuthTokenMissing)
        let pairing = self.problem(.pairingRequired)
        let certificate = self.problem(.tlsPinMismatch, owner: .network)
        #expect(ChatConnectionStatus.resolve(self.input(.error, problem: token)) == .signIn(token))
        #expect(ChatConnectionStatus.resolve(self.input(.error, problem: pairing)) == .pairing(pairing))
        #expect(ChatConnectionStatus.resolve(self.input(.error, problem: certificate)) == .certificate(certificate))
        for kind in [GatewayConnectionProblem.Kind.protocolMismatch, .gatewayAuthTokenMismatch, .unknown] {
            let problem = self.problem(kind)
            #expect(ChatConnectionStatus.resolve(self.input(.error, problem: problem)) == .problem(problem))
        }
        #expect(ChatConnectionStatus.resolve(self.input(.error)) == nil)
    }

    @MainActor
    private final class DetailsCount {
        var value = 0
    }

    @Test
    @MainActor
    func `a problem without its own recovery names its title and opens its details`() async {
        let detailsShown = DetailsCount()
        let recovery = GatewayProblemRecovery(perform: { _ in }, showDetails: { detailsShown.value += 1 })
        let rejected = GatewayConnectionProblem(
            kind: .unknown,
            owner: .unknown,
            title: "Gateway rejected the connection",
            message: "operator role policies require a verified user identity",
            retryable: false,
            pauseReconnect: true)
        let status = ChatConnectionStatus.problem(rejected)
            .strip(host: "Studio", waitBeforeShowing: .zero, recovery: recovery) {}
        #expect(status.text == "Gateway rejected the connection")
        #expect(status.systemImage == "exclamationmark.triangle")
        #expect(status.action?.title == "Details")
        #expect(ChatConnectionStatus.symbol(for: self.problem(.gatewayAuthTokenMismatch)) == "key")
        #expect(ChatConnectionStatus.symbol(for: self.problem(.deviceSignatureExpired)) == "lock.shield")
        await status.action?.perform()
        #expect(detailsShown.value == 1)
    }

    @Test
    func `the top banner leaves out only what the chat's strip shows`() {
        let pairing = self.problem(.pairingRequired)
        #expect(ChatConnectionStatus.carries(pairing, chatState: .error))
        // The chat itself is connected, so its strip is empty: the banner keeps the problem.
        #expect(!ChatConnectionStatus.carries(pairing, chatState: .connected))
        #expect(ChatConnectionStatus.carries(self.unreachableProblem, chatState: .connecting))
        #expect(ChatConnectionStatus.carries(self.problem(.protocolMismatch), chatState: .error))
        #expect(!ChatConnectionStatus.carries(self.problem(.protocolMismatch), chatState: .connected))
    }

    @Test
    func `with Talk on, only a problem with a recovery shows, since Talk's row says Offline`() {
        var reconnecting = self.input(.connecting)
        reconnecting.isTalkActive = true
        var notConnected = self.input(.disconnected)
        notConnected.isTalkActive = true
        let pairing = self.problem(.pairingRequired)
        var rejected = self.input(.error, problem: pairing)
        rejected.isTalkActive = true
        #expect(ChatConnectionStatus.resolve(reconnecting) == nil)
        #expect(ChatConnectionStatus.resolve(notConnected) == .notConnected)
        #expect(ChatConnectionStatus.resolve(rejected) == .pairing(pairing))
    }

    @Test
    @MainActor
    func `no button while the app is still trying on its own, Try again once it stops`() {
        func action(_ status: ChatConnectionStatus) -> String? {
            status.strip(host: "Studio", waitBeforeShowing: .zero, recovery: nil) {}.action?.title
        }
        #expect(action(.reconnecting) == nil)
        #expect(action(.unreachable) == nil)
        #expect(action(.notConnected) == "Try again")
    }

    @Test
    @MainActor
    func `connection status labels omit periods and keep progress ellipses`() {
        func text(_ status: ChatConnectionStatus, first: Bool = false) -> String {
            status.strip(host: "Studio", waitBeforeShowing: .zero, isFirstConnect: first, recovery: nil) {}.text
        }
        #expect(text(.reconnecting, first: true) == "Connecting to Studio…")
        #expect(text(.reconnecting) == "Reconnecting to Studio…")
        #expect(text(.notConnected) == "Not connected to Studio")
        #expect(text(.unreachable) == "Can’t reach Studio")
        #expect(text(.signIn(self.problem(.gatewayAuthTokenMismatch))) == "Sign in to Studio again")
        let device = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        #expect(text(.pairing(self.problem(.pairingRequired))) == "Approve this \(device) on Studio")
        #expect(text(.certificate(self.problem(.tlsPinMismatch, owner: .network))) == "Verify Studio again")
        #expect(text(.certificate(self.problem(.tlsCertificateUntrusted, owner: .network))) == "Can’t verify Studio")
    }

    @Test
    @MainActor
    func `the strip names the banner's recovery short and never offers to reset onboarding`() {
        let recovery = GatewayProblemRecovery(perform: { _ in }, showDetails: {})
        let retry = OpenClawChatStatus.Action(title: "Try again") {}
        #expect(recovery.action(for: self.problem(.gatewayAuthTokenMismatch), retry: retry) == nil)
        #expect(recovery.action(for: self.problem(.gatewayAuthTokenMissing), retry: retry)?.title == "Settings")
        #expect(recovery.action(for: self.problem(.pairingRequired), retry: retry)?.title == "Show steps")
        #expect(recovery.action(for: self.unreachableProblem, retry: retry)?.title == "Try again")
    }

    @Test
    func `an approval that failed for lack of connection turns reconnecting into can't reach`() {
        #expect(ChatConnectionStatus.resolve(self.input(.connecting, approvalFailed: true)) == .unreachable)
    }

    @Test(arguments: [false, true])
    @MainActor
    func reconnection(previouslyConnected: Bool) {
        var now = ContinuousClock.now
        let strip = OpenClawChatStatusStrip(now: { now }, voiceOverRunning: { false })
        let model = NodeAppModel()
        let controller = GatewayConnectionController(appModel: model, startDiscovery: false)
        func content(
            _ phase: ScenePhase,
            _ state: GatewayDisplayState,
            problem: GatewayConnectionProblem? = nil) -> some View
        {
            Color.clear
                .modifier(ChatConnectionStrip(strip: strip, input: self.input(state, problem: problem)))
                .environment(model)
                .environment(controller)
                .environment(\.scenePhase, phase)
        }
        let host = UIHostingController(rootView: content(.active, previouslyConnected ? .connected : .connecting))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        host.view.layoutIfNeeded()
        func show(
            _ phase: ScenePhase,
            _ state: GatewayDisplayState,
            problem: GatewayConnectionProblem? = nil)
        {
            host.rootView = content(phase, state, problem: problem)
            host.view.setNeedsLayout()
            host.view.layoutIfNeeded()
        }
        show(.background, .connecting)
        now += .seconds(10)
        show(.inactive, .connecting)
        let wait: Duration = .seconds(3)
        #expect(strip.current == nil)
        now += .milliseconds(100)
        // Auto-connect briefly reports disconnected while restoring its route. These are
        // different sentences about the same uninterrupted wait.
        show(.active, .disconnected)
        now += .milliseconds(100)
        show(.active, .connecting)
        now += wait - .milliseconds(201)
        #expect(strip.current == nil)
        now += .milliseconds(1)
        #expect(strip.current?.appearDelay == wait)
        show(.active, .disconnected)
        #expect(strip.current?.priority == OpenClawChatStatusPriority.notConnected)
        let firstPost = strip.entries[ChatConnectionStatus.stripID]?.postedAt
        show(.inactive, .disconnected)
        #expect(strip.current?.priority == OpenClawChatStatusPriority.notConnected)
        show(.active, .disconnected)
        #expect(strip.current?.priority == OpenClawChatStatusPriority.notConnected)
        #expect(strip.entries[ChatConnectionStatus.stripID]?.postedAt == firstPost)
        show(.active, .connected)
        #expect(strip.current == nil)

        show(.active, .connecting)
        now += .seconds(2)
        #expect(strip.current == nil)
        show(.active, .connected)
        now += .seconds(2)
        #expect(strip.current == nil)

        let kinds: [GatewayConnectionProblem.Kind] = [
            .gatewayAuthTokenMismatch,
            .pairingRequired,
            .tlsPinMismatch,
            .unknown,
        ]
        for kind in kinds {
            show(.active, .connecting)
            show(.active, .error, problem: self.problem(kind))
            #expect(strip.current?.priority == OpenClawChatStatusPriority.unreachable)
            show(.active, .connected)
            #expect(strip.current == nil)
        }
    }

    @Test
    func `a host shows without its port, and a bare address reads OpenClaw`() {
        #expect(ChatConnectionStatus.displayHost("127.0.0.1:49940") == "OpenClaw")
        #expect(ChatConnectionStatus.displayHost("studio.local:18789") == "studio.local")
        #expect(ChatConnectionStatus.displayHost("[fd7a:115c::1]:18789") == "OpenClaw")
        #expect(ChatConnectionStatus.displayHost("fd7a:115c::1") == "OpenClaw")
        #expect(ChatConnectionStatus.displayHost("Studio") == "Studio")
    }
}
