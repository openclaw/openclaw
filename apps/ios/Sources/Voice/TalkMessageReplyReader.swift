import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol

struct TalkMessageReply: Equatable {
    let text: String
    let runID: String?
}

struct TalkMessageReplyReader {
    private static let waitTimeoutMs = 60000
    private static let completedReplyTimeout: Duration = .seconds(12)
    private static let consumedReplyTimeout: Duration = .seconds(600)

    let gateway: GatewayNodeSession
    let message: OpenClawChatAcceptedMessage

    func reply() async -> TalkMessageReply? {
        guard let route = await self.gateway.currentRoute() else { return nil }
        let transport = IOSGatewayChatTransport(gateway: self.gateway, globalAgentId: self.message.agentID)
        while !Task.isCancelled, await self.gateway.currentRoute() == route {
            guard let result = await transport.waitForRunResult(
                runId: self.message.runID,
                timeoutMs: Self.waitTimeoutMs,
                ifCurrentRoute: route)
            else { return nil }
            if let side = result.sideReply(for: self.message.runID) {
                return side.isError ? nil : TalkMessageReply(text: side.text, runID: self.message.runID)
            }
            switch result.observation {
            case .terminal(.completed):
                return await self.completedReply(transport: transport, route: route)
            case let .sideReply(text):
                return TalkMessageReply(text: text, runID: self.message.runID)
            case .terminal(.failed), .unavailable:
                return nil
            case .checkAgain:
                do { try await Task.sleep(for: .seconds(1)) } catch { return nil }
            }
        }
        return nil
    }

    private func completedReply(
        transport: IOSGatewayChatTransport,
        route: GatewayNodeSessionRoute) async -> TalkMessageReply?
    {
        let started = ContinuousClock.now
        var timeout = Self.completedReplyTimeout
        var inputRunIDs: [String]? = [self.message.inputRunID]
        while !Task.isCancelled, ContinuousClock.now - started < timeout {
            do {
                let history = try await transport.requestHistory(
                    sessionKey: self.message.sessionKey,
                    agentID: self.message.agentID,
                    inputRunIDs: inputRunIDs,
                    ifCurrentRoute: route)
                if let reply = OpenClawChatHistoryPresentation.completedReply(
                    from: history.messages ?? [],
                    runID: self.message.inputRunID,
                    inputConsumptions: history.inputConsumptions)
                {
                    return try await self.visibleReply(reply, route: route)
                }
                if history.inputConsumptions?.contains(where: { $0.runId == self.message.inputRunID }) == true {
                    timeout = Self.consumedReplyTimeout
                }
            } catch where inputRunIDs != nil && IOSGatewayChatTransport.isUnsupportedHistoryInputRunIDsError(error) {
                inputRunIDs = nil
                continue
            } catch {
                GatewayDiagnostics.log("talk: message reply read failed error=\(error.localizedDescription)")
                return nil
            }
            do { try await Task.sleep(for: .milliseconds(500)) } catch { return nil }
        }
        return nil
    }

    private func visibleReply(
        _ reply: OpenClawChatMessage,
        route: GatewayNodeSessionRoute) async throws -> TalkMessageReply?
    {
        var message = reply
        if message.isTruncated {
            guard let messageID = message.transcriptMessageID, !messageID.isEmpty else { return nil }
            let data = try await self.gateway.request(
                OpenClawChatGatewayRequests.fullMessage(
                    sessionKey: self.message.sessionKey,
                    agentID: self.message.agentID,
                    messageID: messageID),
                ifCurrentRoute: route)
            let result = try JSONDecoder().decode(ChatMessageGetResult.self, from: data)
            guard result.ok, let encoded = result.message,
                  let full = try? GatewayPayloadDecoding.decode(encoded, as: OpenClawChatMessage.self),
                  full.transcriptMessageID == messageID, !full.isTruncated, full.isCompletedReply
            else { return nil }
            message = full
        }
        return ChatMessageVisibleText.visibleText(in: message).trimmedNonEmpty.map {
            TalkMessageReply(text: $0, runID: reply.transcriptRunID)
        }
    }
}
