import Foundation
import OpenClawChatUI
import OpenClawProtocol
import SwiftUI

extension OpenClawForwardedSessionAccess {
    init(
        generation: UInt64,
        missing: Binding<Set<OpenClawChatSessionLink>>,
        readSend: @escaping @MainActor (String, String) async -> Data? = { _, _ in nil },
        resender: OpenClawSentMessageResender? = nil,
        read: @escaping @MainActor (OpenClawChatSessionLink) async throws -> OpenClawChatSessionEntry?)
    {
        self.init(generation: generation, readSend: readSend, resender: resender) { link in
            guard let found = try? await read(link) != nil, !Task.isCancelled else { return false }
            if missing.wrappedValue.contains(link) == found {
                if found { missing.wrappedValue.remove(link) } else { missing.wrappedValue.insert(link) }
            }
            return found
        }
    }
}

@MainActor
final class TranscriptLinkOpener {
    private var openURL: OpenURLAction?

    func action(
        app: NodeAppModel,
        session: Binding<OpenClawChatSessionLink?>?,
        automation: Binding<AutomationLinkTarget?>) -> OpenURLAction
    {
        if let openURL { return openURL }
        let action = OpenURLAction { url in
            if let session, let link = app.transcriptSessionLink(url) {
                session.wrappedValue = link
                return .handled
            }
            guard let job = AutomationLink.jobID(in: url, app: app) else { return .systemAction }
            automation.wrappedValue = AutomationLinkTarget(id: job, gatewayID: app.chatTranscriptCacheGatewayID)
            return .handled
        }
        self.openURL = action
        return action
    }
}

extension GatewayConnectConfig {
    /// The link the Control UI copies for a chat. It carries no connection credentials.
    func sessionLink(for session: OpenClawChatSessionEntry, mainKey: String) -> URL? {
        let parts = session.key.components(separatedBy: ":")
        let isQualified = parts.count >= 3 && parts[0].lowercased() == "agent"
        let rest = isQualified ? Array(parts.dropFirst(2)) : parts
        guard isQualified || parts[0].lowercased() != "agent", !rest.contains(where: \.isEmpty),
              let agent = (isQualified ? parts[1] : session.agentId)?.trimmedNonEmpty?.lowercased()
        else { return nil }
        let name = rest.count == 1 ? rest[0].lowercased() : nil
        let isMain = name == mainKey.lowercased() || (!isQualified && (name == "main" || name == "global"))
        let encoded = ([agent] + (isMain ? [] : rest)).compactMap(SessionDashboardScreen.encodedRouteSegment)
        guard encoded.count == (isMain ? 1 : rest.count + 1) else { return nil }
        // A lone segment could otherwise read as a short session ID or a reserved name.
        let literal = !isMain && rest.count == 1 ? ["~key"] : []
        let face = session.boardFace == "dashboard" ? "dashboard" : "chat"
        let path = ([face, encoded[0]] + literal + encoded.dropFirst()).joined(separator: "/")
        var config = self
        if let controlUiLinkURL { config.url = controlUiLinkURL }
        guard let page = AuthenticatedControlUI.pageURL(config: config, path: path, queryItems: []),
              var components = URLComponents(url: page, resolvingAgainstBaseURL: false)
        else { return nil }
        components.user = nil
        components.password = nil
        return components.url
    }
}

extension NodeAppModel {
    func sessionLink(for session: OpenClawChatSessionEntry) -> URL? {
        self.activeGatewayConnectConfig?.sessionLink(for: session, mainKey: self.sessionLinkMainKey)
    }

    private var sessionLinkMainKey: String {
        OpenClawChatSessionRoutingContract.parse(self.chatSessionRoutingContract)?.mainKey ?? "main"
    }

    func transcriptSessionLink(_ url: URL) -> OpenClawChatSessionLink? {
        let page = AuthenticatedControlUI.pageURL(config: self.activeGatewayConnectConfig, path: "", queryItems: [])
        let context = self.chatPresentation.viewModel?.sourceLinkContext ?? page.map {
            OpenClawChatSourceContext(gatewayURL: $0, basePath: $0.path(percentEncoded: true))
        }
        return OpenClawChatSessionLink.parse(url, context: context, mainKey: self.sessionLinkMainKey)
    }

    func readSentMessage(sessionKey: String, runID: String, authority: UInt64) async -> Data? {
        guard !self.isLocalChatFixtureEnabled, authority == self.operatorAuthorityGeneration,
              let gatewayID = self.chatTranscriptCacheGatewayID,
              let route = await self.operatorSession.currentRoute(ifGatewayID: gatewayID) else { return nil }
        return try? await self.operatorSession.request(.init(
            method: "sessions.get",
            params: [
                "key": AnyCodable(sessionKey), "limit": AnyCodable(1),
                "inputRunIds": AnyCodable([runID, runID + ":resend"]),
            ],
            timeoutMs: 10000), ifCurrentRoute: route)
    }

    var sentMessageResender: OpenClawSentMessageResender {
        let gatewayID = self.chatTranscriptCacheGatewayID
        let authority = self.operatorAuthorityGeneration
        return OpenClawSentMessageResender(
            isAllowed: {
                guard let gatewayID, let route = await self.operatorSession.currentRoute(ifGatewayID: gatewayID),
                      let scopes = await self.operatorSession.currentOperatorScopes(ifCurrentRoute: route),
                      authority == self.operatorAuthorityGeneration
                else { return false }
                return ChatSideChat.canCreate(scopes: scopes)
            },
            send: { message in
                guard let gatewayID, let route = await self.operatorSession.currentRoute(ifGatewayID: gatewayID),
                      authority == self.operatorAuthorityGeneration
                else { throw URLError(.notConnectedToInternet) }
                _ = try await self.operatorSession.request(.init(
                    method: "chat.send",
                    params: [
                        "sessionKey": AnyCodable(message.sessionKey),
                        "expectedSessionId": AnyCodable(message.sessionID),
                        "message": AnyCodable(message.text),
                        "deliver": AnyCodable(false),
                        "widgetPrompt": AnyCodable(true),
                        "idempotencyKey": AnyCodable(message.runID),
                    ],
                    timeoutMs: Double(OpenClawChatGatewayRequests.sendTimeoutMs([]))), ifCurrentRoute: route)
            })
    }

    /// Read the selected row, not the sidebar's first page. A missing or invisible row must not create a chat.
    func readLinkedSession(_ link: OpenClawChatSessionLink, model: OpenClawChatViewModel) async throws
        -> OpenClawChatSessionEntry?
    {
        let key: String
        var lookup: [String: AnyCodable]?
        switch link.reference {
        case .main: key = model.mainSessionKey(forAgent: link.agentID)
        case let .key(literal): key = literal
        case let .slug(literal, slug):
            key = literal
            lookup = ["reference": AnyCodable(["key": literal, "slug": slug])]
        case let .short(literal, id, hint):
            key = literal
            lookup = ["shortId": AnyCodable(id)]
            if let hint { lookup?["slugHint"] = AnyCodable(hint) }
        }
        if self.isLocalChatFixtureEnabled {
            return model.sessions.first { $0.key == key }
        }
        guard let gatewayID = self.chatTranscriptCacheGatewayID,
              let route = await self.operatorSession.currentRoute(ifGatewayID: gatewayID)
        else { throw URLError(.notConnectedToInternet) }
        var resolvedKey = key
        if var lookup {
            struct Resolution: Decodable {
                let key: String?
                let candidates: [Candidate]?
                struct Candidate: Decodable {}
            }
            lookup["agentId"] = AnyCodable(link.agentID)
            lookup["allowMissing"] = AnyCodable(true)
            lookup["includeGlobal"] = AnyCodable(true)
            lookup["includeUnknown"] = AnyCodable(true)
            let data = try await self.operatorSession.request(
                .init(method: "sessions.resolve", params: lookup, timeoutMs: 10000), ifCurrentRoute: route)
            let result = try JSONDecoder().decode(Resolution.self, from: data)
            guard result.candidates == nil else { return nil }
            resolvedKey = result.key ?? key
        }
        struct Descriptor: Decodable { let session: OpenClawChatSessionEntry? }
        let data = try await self.operatorSession.request(.init(
            method: "sessions.describe",
            params: ["key": AnyCodable(resolvedKey), "agentId": AnyCodable(link.agentID)],
            timeoutMs: 10000), ifCurrentRoute: route)
        return try JSONDecoder().decode(Descriptor.self, from: data).session
    }
}
