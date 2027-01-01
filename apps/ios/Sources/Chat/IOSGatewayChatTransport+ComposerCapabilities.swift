import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import OSLog

extension IOSGatewayChatTransport {
    var supportsComposerCapabilities: Bool {
        true
    }

    func loadComposerCapabilityCatalog(
        sessionKey: String,
        agentID: String?,
        isLocalDraft: Bool) async -> OpenClawChatComposerCapabilityCatalog
    {
        guard let route = await self.currentSessionMutationRoute() else {
            return OpenClawChatComposerCapabilityCatalog()
        }
        async let operatorScopes = self.gateway.currentOperatorScopes(ifCurrentRoute: route)
        async let patchMethodAdvertised = self.gateway.supportsServerMethod(
            "sessions.patch",
            ifCurrentRoute: route)
        async let archiveMethodAdvertised = self.gateway.supportsServerMethod(
            "skills.workshop.archive",
            ifCurrentRoute: route)
        async let settingsSupportRequest = self.sessionSettingsSupport(ifCurrentRoute: route)
        let scopes = await operatorScopes ?? []
        let canAdmin = scopes.contains("operator.admin")
        let canWrite = canAdmin || scopes.contains("operator.write")
        let canRead = canWrite || scopes.contains("operator.read")
        let target = self.sessionTarget(for: sessionKey, overrideAgentID: agentID)
        let targetAgentID = Self.composerAgentID(for: target)

        async let configRequest = self.composerResponse(
            OpenClawChatGatewayRequests.composerConfigGet(),
            as: ComposerConfigSnapshot.self,
            canRead: canRead,
            route: route)
        async let skillsRequest = self.composerResponse(
            OpenClawChatGatewayRequests.composerSkillsStatus(agentID: targetAgentID),
            as: SkillsStatusReport.self,
            canRead: canRead,
            route: route)
        async let toolsRequest = self.composerResponse(
            OpenClawChatGatewayRequests.composerToolsEffective(
                sessionKey: target.sessionKey,
                agentID: target.agentID),
            as: ToolsEffectiveResult.self,
            canRead: canRead && !isLocalDraft,
            route: route)
        let configSurface = await configRequest
        let configuredServers = configSurface.value?.runtimeConfig.mcp?.servers ?? [:]
        async let authRequest = self.composerResponse(
            OpenClawChatGatewayRequests.composerMcpAuthStatus(),
            as: McpAuthStatusResult.self,
            canRead: canRead && configuredServers.values.contains { $0.auth == "oauth" },
            route: route)
        let (
            authSurface,
            skillsSurface,
            toolsSurface,
            patchCapability,
            archiveCapability,
            settingsSupport) = await (
            authRequest,
            skillsRequest,
            toolsRequest,
            patchMethodAdvertised,
            archiveMethodAdvertised,
            settingsSupportRequest)
        let patchAdvertised = patchCapability == true
        let sessionSettingsAvailable = settingsSupport.settingsContract && patchAdvertised
        let defaultAgentID = await OpenClawChatSessionKey.agentID(
            from: self.gateway.waitForCurrentMainSessionKey(ifCurrentRoute: route))
        let workshopShowsAgent = targetAgentID == nil || targetAgentID == defaultAgentID

        guard await self.gateway.currentRoute() == route else {
            return OpenClawChatComposerCapabilityCatalog()
        }
        let config = configSurface.value
        let skillsReport = skillsSurface.value
        let effectiveTools = toolsSurface.value
        let toolsByServer = Self.composerToolsByServer(effectiveTools)
        var authByServer: [String: String] = [:]
        for entry in authSurface.value?.servers ?? [] {
            if let name = entry["serverName"]?.value as? String {
                authByServer[name] = entry["state"]?.value as? String
            }
        }
        let connectorNames = Set(configuredServers.keys).union(toolsByServer.keys).sorted()
        let failedSurfaces = [
            configSurface.failed ? String(localized: "Web search and connectors") : nil,
            skillsSurface.failed ? String(localized: "Skills") : nil,
            toolsSurface.failed ? String(localized: "Tools") : nil,
        ].compactMap(\.self)
        let failureMessage = failedSurfaces.isEmpty
            ? nil
            : String(
                format: String(localized: "Couldn’t load %@. Try again."),
                failedSurfaces.joined(separator: ", "))

        return OpenClawChatComposerCapabilityCatalog(
            sessionSettingsAvailable: sessionSettingsAvailable,
            modelMutationAvailable: Self.composerMutationAvailable(
                methodSupport: patchCapability,
                allowedByScope: canWrite),
            effortMutationAvailable: Self.composerMutationAvailable(
                methodSupport: patchCapability,
                allowedByScope: canWrite),
            verboseMutationAvailable: Self.composerMutationAvailable(
                methodSupport: patchCapability,
                allowedByScope: canAdmin),
            webSearchBaseEnabled: config?.runtimeConfig.tools?.web?.search?.enabled != false,
            webSearchAvailable: configSurface.loaded,
            skills: (skillsReport?.skills ?? []).map(Self.composerSkill).sorted { $0.name < $1.name },
            connectors: connectorNames.map { name in
                OpenClawChatComposerConnector(
                    name: name,
                    baseEnabled: configuredServers[name]?.enabled != false,
                    tools: toolsByServer[name] ?? [],
                    status: Self.composerConnectorStatus(
                        server: name,
                        catalog: effectiveTools,
                        hasTools: toolsByServer[name] != nil,
                        auth: authByServer[name]))
            },
            skillsAvailable: skillsSurface.loaded,
            connectorsAvailable: configSurface.loaded,
            toolAccessAvailable: toolsSurface.loaded,
            permissionMutationAvailable: sessionSettingsAvailable && settingsSupport.settingsCAS && canWrite,
            sessionSettingsCASAvailable: settingsSupport.settingsCAS,
            toolOverrideMutationAvailable: sessionSettingsAvailable && settingsSupport.settingsCAS && canAdmin,
            toolOverrideMutationRequiresGatewayUpgrade: sessionSettingsAvailable &&
                !settingsSupport.settingsCAS,
            canSelectFullPermission: sessionSettingsAvailable && settingsSupport.settingsCAS && canAdmin,
            learnedSkillArchiveAvailable: canAdmin && archiveCapability == true && workshopShowsAgent &&
                config != nil && config?.runtimeConfig.gateway?.controlUi?.enabled != false,
            loadFailureMessage: failureMessage)
    }

    func sessionSettingsSupport(
        ifCurrentRoute route: GatewayNodeSessionRoute) async -> (
        settingsContract: Bool,
        settingsCAS: Bool)
    {
        async let settingsContract = self.gateway.supportsServerCapability(
            .sessionSettingsContract,
            ifCurrentRoute: route)
        async let settingsCAS = self.gateway.supportsServerCapability(
            .sessionSettingsCAS,
            ifCurrentRoute: route)
        return await (settingsContract == true, settingsCAS == true)
    }

    static func composerMutationAvailable(methodSupport: Bool?, allowedByScope: Bool) -> Bool {
        methodSupport == nil || (methodSupport == true && allowedByScope)
    }

    static func composerAgentID(for target: OpenClawChatSessionTarget) -> String? {
        target.agentID ?? OpenClawChatSessionKey.agentID(from: target.sessionKey)
    }

    private func composerResponse<T: Decodable & Sendable>(
        _ request: OpenClawChatGatewayRequest,
        as type: T.Type,
        canRead: Bool,
        route: GatewayNodeSessionRoute) async -> ComposerSurface<T>
    {
        guard canRead,
              await self.gateway.supportsServerMethod(request.method, ifCurrentRoute: route) == true
        else { return .init(value: nil, failed: false) }
        do {
            let data = try await self.gateway.request(
                request,
                ifCurrentRoute: route,
                distinguishPreDispatchRouteChange: true)
            return try .init(value: JSONDecoder().decode(type, from: data), failed: false)
        } catch {
            return .init(value: nil, failed: true)
        }
    }

    static func composerSkill(_ skill: SkillStatus) -> OpenClawChatComposerSkill {
        let missing = skill.missing
        let missingDependencies = !missing.bins.isEmpty || !missing.anyBins.isEmpty ||
            !missing.env.isEmpty || !missing.config.isEmpty || !missing.os.isEmpty
        return OpenClawChatComposerSkill(
            key: skill.skillKey,
            name: skill.name,
            description: skill.description,
            baseEnabled: !skill.disabled,
            missingDependencies: missingDependencies,
            blocked: skill.blockedByAllowlist == true || skill.platformIncompatible == true,
            agentFiltered: skill.blockedByAgentFilter == true,
            learned: skill.source == "openclaw-workshop")
    }

    static func composerToolsByServer(
        _ result: ToolsEffectiveResult?) -> [String: [OpenClawChatComposerTool]]
    {
        var tools: [String: [OpenClawChatComposerTool]] = [:]
        for entry in result?.groups.flatMap(\.tools) ?? [] {
            guard (entry.source.value as? String) == "mcp",
                  let server = entry.mcpserver?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !server.isEmpty,
                  let name = entry.mcptoolname?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !name.isEmpty
            else { continue }
            tools[server, default: []].append(OpenClawChatComposerTool(
                name: name,
                label: entry.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? name
                    : entry.label,
                description: entry.description,
                baseEnabled: true,
                sessionDenied: entry.deniedbysession == true))
        }
        return tools.mapValues { values in
            Dictionary(grouping: values, by: \.name).values.compactMap(\.first).sorted { $0.name < $1.name }
        }
    }

    static func composerConnectorStatus(
        server: String, catalog: ToolsEffectiveResult?, hasTools: Bool, auth: String?) -> OpenClawChatConnectorStatus?
    {
        // A saved shared grant is not a connection. An absent grant record says nothing about requester OAuth.
        switch auth {
        case "requires-authorization", "unauthenticated": return .signInRequired
        case "pending-authorization": return .signInPending
        default: break
        }
        guard let catalog else { return nil }
        let notices = catalog.notices ?? []
        if let error = notices.first(where: { $0.id == "mcp-server-diagnostic:\(server)" }) {
            return .error(error.message)
        }
        for notice in notices where notice.servers?.contains(server) == true {
            switch notice.id {
            case "mcp-not-yet-connected": return .notConnected
            case "mcp-not-yet-listed", "mcp-stale-catalog": return .toolsPending
            default: continue
            }
        }
        // A previous listing may survive reconnects. It proves discovery, not a live transport.
        return hasTools ? .toolsListed : .noTools
    }

    func sendMessage(
        sessionKey: String,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        try await self.sendMessage(
            sessionKey: sessionKey,
            agentID: nil,
            message: message,
            thinking: thinking,
            idempotencyKey: idempotencyKey,
            attachments: attachments,
            ifCurrentRoute: nil)
    }

    func sendMessage(
        sessionKey: String,
        agentID: String?,
        expectedSessionRoutingContract: String?,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        try await self.sendMessage(
            sessionKey: sessionKey,
            target: OpenClawChatSendTarget(
                agentID: agentID,
                expectedSessionRoutingContract: expectedSessionRoutingContract,
                expectedSessionSettings: nil),
            message: message,
            thinking: thinking,
            idempotencyKey: idempotencyKey,
            attachments: attachments)
    }

    func sendMessage(
        sessionKey: String,
        target: OpenClawChatSendTarget,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        if ScreenshotFixtureMode.failsSends { throw ScreenshotFixtureMode.sendTimeoutError }
        guard let route = await self.currentSessionMutationRoute(),
              let supportsRoutingContract = await gateway.supportsServerCapability(
                  .chatSendRoutingContract,
                  ifCurrentRoute: route)
        else { throw OpenClawChatTransportSendError.notDispatched }
        if let owner = target.voiceNoteOwner, await self.voiceNoteOwner(on: route) != owner {
            throw OpenClawChatTransportSendError.notDispatched
        }
        let guardedContract = OpenClawChatSessionRoutingContract.expectedValue(
            target.expectedSessionRoutingContract,
            serverSupportsGuard: supportsRoutingContract)
        return try await self.sendMessage(
            sessionKey: sessionKey,
            agentID: target.agentID,
            expectedSessionRoutingContract: guardedContract,
            expectedSessionSettings: target.expectedSessionSettings,
            queueMode: target.queueMode,
            message: message,
            thinking: thinking,
            idempotencyKey: idempotencyKey,
            attachments: attachments,
            replyToId: target.replyToId,
            mentions: target.mentions,
            ifCurrentRoute: route,
            distinguishPreDispatchRouteChange: true)
    }

    func sendMessage(
        sessionKey: String,
        agentID: String? = nil,
        expectedSessionRoutingContract: String? = nil,
        expectedSessionSettings: OpenClawChatSessionSettingsExpectation? = nil,
        queueMode: OpenClawChatQueueMode? = nil,
        message: String,
        thinking: String?,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload],
        replyToId: String? = nil,
        expectedLeafEntryID: String? = nil,
        mentions: [OpenClawChatHumanMention] = [],
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute?,
        distinguishPreDispatchRouteChange: Bool = false) async throws -> OpenClawChatSendResponse
    {
        let supportsSettingsCAS = if let expectedRoute {
            await self.gateway.supportsServerCapability(
                .sessionSettingsCAS,
                ifCurrentRoute: expectedRoute) == true
        } else {
            false
        }
        guard expectedSessionSettings == nil || supportsSettingsCAS else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        let target = self.sessionTarget(for: sessionKey, overrideAgentID: agentID)
        let request = OpenClawChatGatewayRequests.sendMessage(
            sessionKey: target.sessionKey,
            agentID: target.agentID,
            expectedSessionRoutingContract: expectedSessionRoutingContract,
            expectedSessionSettings: expectedSessionSettings,
            supportsSessionSettingsCAS: supportsSettingsCAS,
            queueMode: queueMode,
            message: message,
            thinking: thinking,
            idempotencyKey: idempotencyKey,
            attachments: attachments,
            replyToId: replyToId,
            mentions: mentions)
            .expectingLeaf(expectedLeafEntryID)
        do {
            let res = try await gateway.request(
                request,
                ifCurrentRoute: expectedRoute,
                distinguishPreDispatchRouteChange: distinguishPreDispatchRouteChange,
                reportSocketLoss: true)
            let response = try JSONDecoder().decode(OpenClawChatSendResponse.self, from: res)
            // Only a newly admitted user send to Home represents a new interaction. Queueing a draft,
            // opening Chat, and replaying an idempotent response must not seed the system suggestions.
            if response.status == "started", let expectedRoute, let outboxGatewayID,
               await self.gateway.currentRoute(ifGatewayID: outboxGatewayID) == expectedRoute,
               let config = ShareGatewayRelaySettings.loadConfig(),
               GatewayStableIdentifier.matches(config.gatewayStableID, outboxGatewayID),
               let suggestion = IOSShareSuggestion(config), suggestion.contact.sessionKey == target.sessionKey
            {
                suggestion.donate()
            }
            return response
        } catch is GatewayNodeSessionRequestError {
            Self.logger.info("chat.send skipped because the captured route changed before dispatch")
            GatewayDiagnostics.log("chat.send skipped before dispatch: route changed")
            throw OpenClawChatTransportSendError.notDispatched
        } catch {
            Self.logger.error("chat.send failed \(error.localizedDescription, privacy: .public)")
            GatewayDiagnostics.log("chat.send failed error=\(error.localizedDescription)")
            throw error
        }
    }
}

private struct ComposerSurface<Value: Sendable>: Sendable {
    let value: Value?
    let failed: Bool

    var loaded: Bool {
        self.value != nil
    }
}

private struct ComposerConfigSnapshot: Decodable, Sendable {
    let runtimeConfig: ComposerRuntimeConfig
}

private struct ComposerRuntimeConfig: Decodable, Sendable {
    let gateway: ComposerGatewayConfig?
    let mcp: ComposerMCPConfig?
    let tools: ComposerToolsConfig?
}

private struct ComposerGatewayConfig: Decodable, Sendable {
    let controlUi: ComposerControlUIConfig?
}

private struct ComposerControlUIConfig: Decodable, Sendable {
    let enabled: Bool?
}

private struct ComposerMCPConfig: Decodable, Sendable {
    let servers: [String: ComposerMCPServer]?
}

private struct ComposerMCPServer: Decodable, Sendable {
    let enabled: Bool?
    let auth: String?
}

private struct ComposerToolsConfig: Decodable, Sendable {
    let web: ComposerWebToolsConfig?
}

private struct ComposerWebToolsConfig: Decodable, Sendable {
    let search: ComposerWebSearchConfig?
}

private struct ComposerWebSearchConfig: Decodable, Sendable {
    let enabled: Bool?
}
