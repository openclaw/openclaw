import Foundation
import Testing
@testable import OpenClawChatUI

private final class OpeningRequestTransport: CancellingChatTransportStub {
    let listening = DispatchSemaphore(value: 0)

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        self.listening.signal()
        return AsyncStream { $0.finish() }
    }
}

@MainActor
struct ChatOpeningRequestTests {
    @Test
    @available(iOS 26, macOS 26, *)
    func `opening a chat listens before the main thread is free to draw`() {
        let transport = OpeningRequestTransport()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        #expect(transport.listening.wait(timeout: .now() + 5) == .success)
        withExtendedLifetime(model) {}
    }
}
