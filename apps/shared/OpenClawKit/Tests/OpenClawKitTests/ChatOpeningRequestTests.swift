import Foundation
import Testing
@testable import OpenClawChatUI

private final class OpeningRequestTransport: CancellingChatTransportStub {
    let requested = ["main": DispatchSemaphore(value: 0), "other": DispatchSemaphore(value: 0)]
    let listening = DispatchSemaphore(value: 0)

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        self.listening.signal()
        return AsyncStream { $0.finish() }
    }

    func subscribeWithOpeningPage(sessionKey: String, cursor _: String?) async throws -> OpenClawChatOpeningPage? {
        self.requested[sessionKey]?.signal()
        return nil
    }
}

@MainActor
struct ChatOpeningRequestTests {
    @Test
    @available(iOS 26, macOS 26, *)
    func `opening a chat listens and asks for its messages before the main thread is free to draw`() throws {
        let transport = OpeningRequestTransport()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        #expect(transport.listening.wait(timeout: .now() + 5) == .success)
        model.load()
        #expect(try #require(transport.requested["main"]).wait(timeout: .now() + 5) == .success)
        model.switchSession(to: "other")
        #expect(try #require(transport.requested["other"]).wait(timeout: .now() + 5) == .success)
    }
}
