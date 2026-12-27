import SwiftUI
import Testing
@testable import OpenClaw

@MainActor
struct LiveActivityLayoutTests {
    @Test(arguments: [OpenClawActivityAttributes.ContentState.Phase.working, .question, .approval, .failed])
    func `long text stays inside the card and the expanded island`(
        phase: OpenClawActivityAttributes.ContentState.Phase)
    {
        let long = "Checking every login redirect in the router before running the full test suite"
        let presentation = OpenClawActivityPresentation(state: .init(phase: phase, caption: long, line: long))
        let controls = OpenClawActivityControls(
            action: { OpenClawActivityButtonLabel(title: $0.title, primary: $0.isPrimary) },
            mute: { OpenClawActivityRoundButtonLabel(kind: .mute(on: $0), size: $1) },
            endCall: { OpenClawActivityRoundButtonLabel(kind: .endCall, size: $0) },
            stop: { OpenClawActivityStopLabel() })
        let card = OpenClawActivityLockScreenView(
            presentation: presentation,
            badge: "OC",
            samples: [],
            controls: controls)
        let island = OpenClawActivityExpandedBodyView(
            presentation: presentation,
            samples: [],
            controls: controls)
        let available = CGSize(width: 360, height: 1000)

        #expect(UIHostingController(rootView: card).sizeThatFits(in: available).width <= available.width)
        #expect(UIHostingController(rootView: island).sizeThatFits(in: available).width <= available.width)
    }
}
