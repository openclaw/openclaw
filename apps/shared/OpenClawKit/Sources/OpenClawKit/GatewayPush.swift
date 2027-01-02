import OpenClawProtocol

public enum GatewayServerCapability: String, CaseIterable, Sendable {
    case controlUIDashboardPanels = "control-ui-dashboard-panels"
    case gatewayHTTPAuthorization = "gateway-http-authorization-v1"
    case iosAgentFinished = "ios-agent-finished-v1"
    case chatInputCustody = "chat-input-custody-v1"
    case chatSendRequireIdle = "chat.send.requireIdle"
    case chatSendRoutingContract = "chat-send-routing-contract"
    case sessionSideChat = "session-side-chat-v1"
    case sessionScopedChatMetadata = "session-scoped-chat-metadata"
    case sessionScopedStreamDeltas = "session-scoped-stream-deltas"
    case skillPluginCatalogNames = "skill-plugin-catalog-names"
    case publishedModelCatalog = "published-model-catalog"
    case personalSessionPins = "personal-session-pins"
    case sessionArchiveUndo = "session-archive-undo-v1"
    case sessionUnreadAckContract = "session-unread-ack-contract"
    case sessionSettingsContract = "session-settings-contract"
    case sessionSettingsCAS = "session-settings-cas-v1"
    case progressCardAgentScope = "progress-card-agent-scope-v1"
    case systemAgentSetupModelRef = "openclaw-setup-model-ref"
    case nodePermissionErrors = "node-permission-errors"
    case talkChatSettings = "talk-chat-settings"
    case talkSessionCloseDisposition = "talk-session-close-disposition"
}

extension HelloOk {
    public func advertisedServerMethods() -> Set<String>? {
        guard let values = features["methods"]?.value as? [AnyCodable] else { return nil }
        return Set(values.compactMap { $0.value as? String })
    }

    public func supportsServerCapability(_ capability: GatewayServerCapability) -> Bool {
        let values = features["capabilities"]?.value as? [AnyCodable] ?? []
        return values.contains { ($0.value as? String) == capability.rawValue }
    }

    public func advertisedOperatorScopes() -> Set<String>? {
        guard let values = auth["scopes"]?.value as? [AnyCodable] else { return nil }
        return Set(values.compactMap { $0.value as? String })
    }
}

public enum GatewayPush: Sendable {
    case snapshot(HelloOk)
    case event(EventFrame)
    case seqGap(expected: Int, received: Int)

    public var isTerminalChatEvent: Bool {
        guard case let .event(frame) = self,
              frame.event == "chat",
              let state = frame.payload?.dictionaryValue?["state"]?.stringValue
        else { return false }
        return state == "final" || state == "error" || state == "aborted"
    }
}
