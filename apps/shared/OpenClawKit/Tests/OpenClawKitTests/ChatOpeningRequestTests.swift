import Foundation
import Testing
@testable import OpenClawChatUI

private final class OpeningRequestTransport: CancellingChatTransportStub {
    let requested = DispatchSemaphore(value: 0)

    func subscribeWithOpeningPage(sessionKey _: String, cursor _: String?) async throws -> OpenClawChatOpeningPage? {
        self.requested.signal()
        return nil
    }
}

@MainActor
struct ChatOpeningRequestTests {
    @Test
    @available(iOS 26, macOS 26, *)
    func `opening a chat asks for its messages before the main thread is free to draw`() {
        let transport = OpeningRequestTransport()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        model.load()
        #expect(transport.requested.wait(timeout: .now() + 5) == .success)
        model.switchSession(to: "other")
        #expect(transport.requested.wait(timeout: .now() + 5) == .success)
    }
}
