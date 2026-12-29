#if os(macOS)
import SwiftUI

struct ChatFirstRunWelcome: View {
    let viewModel: OpenClawChatViewModel
    let sessionKey: String
    @State private var presented = false

    var body: some View {
        ChatWindowVisibility { visible in
            guard visible, !self.presented else { return }
            self.presented = true
            Task { await self.viewModel.startPresentedFirstRunWelcome(sessionKey: self.sessionKey) }
        }
    }
}

extension OpenClawChatViewModel {
    var emptyFirstRunWelcomeKey: String? {
        guard self.sessionKey.hasSuffix(":dashboard:welcome"),
              let agent = OpenClawChatSessionKey.agentID(from: self.sessionKey),
              self.sessionKey == "agent:\(agent):dashboard:welcome",
              self.hasLoadedLiveHistory, self.sessionId != nil, self.messages.isEmpty,
              !self.isTransportDetached, !self.usesWebConversation else { return nil }
        return self.sessionKey
    }

    func startPresentedFirstRunWelcome(sessionKey: String) async {
        struct Result: Decodable { let started: Bool }
        guard !Task.isCancelled, self.emptyFirstRunWelcomeKey == sessionKey,
              let transport = self.transport as? any OpenClawChatGatewayTransport else { return }
        let session = self.currentSessionSnapshot()
        let sessionId = self.sessionId
        do {
            let data = try await transport.requestChatSessionAction(.init(
                method: "openclaw.setup.welcome.start", params: ["sessionKey": .init(sessionKey)], timeoutMs: 0))
            guard try JSONDecoder().decode(Result.self, from: data).started,
                  !Task.isCancelled, self.isCurrentSession(session), self.sessionId == sessionId else { return }
            self.invalidateHistorySnapshots()
            await self.refreshHistoryAfterRun()
        } catch {
            guard !Task.isCancelled, self.isCurrentSession(session), self.sessionId == sessionId else { return }
            self.errorText = error.localizedDescription
        }
    }
}
#endif
