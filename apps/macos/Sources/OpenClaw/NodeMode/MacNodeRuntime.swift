import CoreLocation
import Foundation
import OpenClawIPC
import OpenClawKit

actor MacNodeRuntime {
    private static let maxGatewayPayloadBytes = 25 * 1024 * 1024
    private static let maxInlineMediaRawBytes = (maxGatewayPayloadBytes / 4) * 3
    private static let cuaOwnedCommands = Set([
        OpenClawScreenCommand.snapshot.rawValue,
        OpenClawComputerCommand.act.rawValue,
    ])
    private let cameraCapture = CameraCaptureService()
    private let cameraPTZ: any CameraPTZServicing
    private let nodeHostWorker: (any MacNodeHostWorking)?
    private let makeMainActorServices: @Sendable () async -> any MacNodeRuntimeMainActorServices
    private let desktopAvailability: MacDesktopAvailabilityCoordinator?
    private let windowObservationDirectory: URL?
    // Injectable so tests pin the gate instead of racing on process-global UserDefaults.
    private let computerControlEnabled: @Sendable () -> Bool
    private let computerControlProvider: @Sendable () -> ComputerControlProvider
    private let canvasHostedSurfaceResolver: MacNodeCanvasHostedSurfaceResolver
    private let codexThreadCatalogEnabled: @Sendable () -> Bool
    private let codexThreadCatalogClient: MacNodeCodexThreadCatalogClient
    private let codexThreadListRequest: @Sendable (String?) async throws -> String
    private let codexThreadTurnsRequest: @Sendable (String?) async throws -> String
    private var cachedMainActorServices: (any MacNodeRuntimeMainActorServices)?
    /// Single-flight lazy initialization. Separate service instances would split
    /// ownership of held computer input and make lifecycle release incomplete.
    private var mainActorServicesInitializationTask: Task<any MacNodeRuntimeMainActorServices, Never>?
    /// Invalidates computer actions admitted before a lifecycle release, including
    /// the first action while the shared main-actor services are still initializing.
    private var computerInputReleaseGeneration: UInt64 = 0
    private var activeDesktopInvokes: [String: MacDesktopAvailabilityCoordinator.Permit] = [:]
    private var mainSessionKey: String = "main"

    init(
        nodeHostWorker: (any MacNodeHostWorking)? = nil,
        cameraPTZ: any CameraPTZServicing = CameraPTZService(),
        desktopAvailability: MacDesktopAvailabilityCoordinator? = nil,
        windowObservationDirectory: URL? = nil,
        makeMainActorServices: @escaping @Sendable () async -> any MacNodeRuntimeMainActorServices = {
            await MainActor.run { LiveMacNodeRuntimeMainActorServices() }
        },
        computerControlEnabled: @escaping @Sendable () -> Bool = {
            isComputerControlEnabled()
        },
        computerControlProvider: @escaping @Sendable () -> ComputerControlProvider = {
            ComputerControlProvider.current()
        },
        canvasSurfaceUrl: @escaping @Sendable () async -> String? = {
            await GatewayConnection.shared.canvasPluginSurfaceUrl()
        },
        refreshCanvasSurfaceUrl: @escaping @Sendable (String?) async -> String? = { _ in nil },
        codexThreadCatalogEnabled: @escaping @Sendable () -> Bool = {
            MacNodeCodexThreadCatalog.shouldAdvertise()
        },
        codexThreadCatalogClient: MacNodeCodexThreadCatalogClient = MacNodeCodexThreadCatalogClient(),
        codexThreadListRequest: (@Sendable (String?) async throws -> String)? = nil,
        codexThreadTurnsRequest: (@Sendable (String?) async throws -> String)? = nil)
    {
        self.nodeHostWorker = nodeHostWorker
        self.cameraPTZ = cameraPTZ
        self.makeMainActorServices = makeMainActorServices
        self.desktopAvailability = desktopAvailability
        self.windowObservationDirectory = windowObservationDirectory
        self.computerControlEnabled = computerControlEnabled
        self.computerControlProvider = computerControlProvider
        self.canvasHostedSurfaceResolver = MacNodeCanvasHostedSurfaceResolver(
            currentSurfaceURL: canvasSurfaceUrl,
            refreshSurfaceURL: refreshCanvasSurfaceUrl)
        self.codexThreadCatalogEnabled = codexThreadCatalogEnabled
        self.codexThreadCatalogClient = codexThreadCatalogClient
        self.codexThreadListRequest = codexThreadListRequest ?? { paramsJSON in
            try await codexThreadCatalogClient.list(paramsJSON: paramsJSON)
        }
        self.codexThreadTurnsRequest = codexThreadTurnsRequest ?? { paramsJSON in
            try await codexThreadCatalogClient.turns(paramsJSON: paramsJSON)
        }
    }

    func updateMainSessionKey(_ sessionKey: String) {
        let trimmed = sessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        self.mainSessionKey = trimmed
    }

    /// One branch per advertised native command keeps command ownership explicit.
    func handleInvoke(_ req: BridgeInvokeRequest) async -> BridgeInvokeResponse {
        let command = req.command
        if Self.cuaOwnedCommands.contains(command) {
            return await self.handleDesktopInvoke(req)
        }
        if let rejection = Self.canvasCommandRejection(req) {
            return rejection
        }
        do {
            switch command {
            case OpenClawCanvasCommand.present.rawValue,
                 OpenClawCanvasCommand.hide.rawValue,
                 OpenClawCanvasCommand.navigate.rawValue:
                return try await handleCanvasInvoke(req)
            case OpenClawCameraCommand.snap.rawValue,
                 OpenClawCameraCommand.clip.rawValue,
                 OpenClawCameraCommand.list.rawValue,
                 OpenClawCameraCommand.ptzStatus.rawValue,
                 OpenClawCameraCommand.ptzControl.rawValue:
                return try await handleCameraInvoke(req)
            case OpenClawLocationCommand.get.rawValue:
                return try await handleLocationInvoke(req)
            case OpenClawScreenCommand.record.rawValue:
                return try await handleScreenRecordInvoke(req)
            case OpenClawSystemCommand.notify.rawValue:
                return try await handleSystemNotify(req)
            case MacNodeCodexThreadCatalogContract.listCommand,
                 MacNodeCodexThreadCatalogContract.turnsCommand:
                return try await self.handleCodexThreadInvoke(req)
            case MacNodeClaudeSessionCatalogContract.listCommand,
                 MacNodeClaudeSessionCatalogContract.readCommand:
                return await self.handleClaudeSessionInvoke(req)
            default:
                // Private supervisor controls are not public pairing capabilities.
                // The shared dispatcher owns their validation and local hosting consent.
                if let nodeHostWorker {
                    return await nodeHostWorker.invoke(req)
                }
                return Self.errorResponse(req, code: .invalidRequest, message: "INVALID_REQUEST: unknown command")
            }
        } catch let error as OpenClawNodeError {
            return BridgeInvokeResponse(id: req.id, ok: false, error: error)
        } catch let error as MacNodeCodexThreadCatalog.CatalogError {
            return Self.errorResponse(
                req,
                code: error.isInvalidRequest ? .invalidRequest : .unavailable,
                message: error.localizedDescription)
        } catch let error as CameraPTZError {
            let code: OpenClawNodeErrorCode = switch error {
            case .invalidRequest, .axisUnsupported: .invalidRequest
            case .deviceNotFound, .unsupported, .partial: .unavailable
            }
            return Self.errorResponse(req, code: code, message: error.localizedDescription)
        } catch let error as MacNodeCanvasTargetError {
            return Self.errorResponse(req, code: .invalidRequest, message: error.localizedDescription)
        } catch {
            return Self.errorResponse(req, code: .unavailable, message: error.localizedDescription)
        }
    }

    private struct DesktopExecutionEnvelope: Decodable {
        var executionId: String?
        var action: String?
    }

    private static func desktopCapabilities(
        provider: ComputerControlProvider,
        action: OpenClawComputerActParams?,
        viewer: Bool) -> [Capability]
    {
        if provider == .peekaboo, action == nil {
            return viewer ? [.screenRecording, .computerControl] : [.screenRecording]
        }
        if let action, provider.supportsPerAppControl {
            let scoped = switch action.action {
            case .listWindows: true
            case .getWindowState: action.windowRef != nil
            case .leftClick, .rightClick:
                action.deliveryMode != .foreground && action.windowRef != nil &&
                    action.observationId != nil && (action.elementRef != nil ||
                        (action.action == .leftClick && action.x != nil && action.y != nil))
            default: false
            }
            if scoped { return [.accessibility, .screenRecording, .computerControl] }
        }
        return [.accessibility, .eventPosting, .screenRecording, .computerControl]
    }

    func handleDesktopConsumerInvoke(
        _ req: BridgeInvokeRequest,
        parent: MacNodeDesktopParent) async -> BridgeInvokeResponse
    {
        guard Self.cuaOwnedCommands.contains(req.command) else {
            return Self.errorResponse(
                req,
                code: .invalidRequest,
                message: "INVALID_REQUEST: invalid desktop consumer operation")
        }
        return await self.handleDesktopInvoke(req, desktopParent: parent)
    }

    private func handleDesktopInvoke(
        _ req: BridgeInvokeRequest,
        desktopParent: MacNodeDesktopParent? = nil) async -> BridgeInvokeResponse
    {
        let envelope: DesktopExecutionEnvelope
        do {
            envelope = try Self.decodeParams(DesktopExecutionEnvelope.self, from: req.paramsJSON ?? "{}")
        } catch {
            return Self.invalidDesktopParamsResponse(req)
        }
        do {
            if let id = envelope.executionId, UUID(uuidString: id) == nil {
                return Self.errorResponse(req, code: .invalidRequest, message: "INVALID_REQUEST: invalid executionId")
            }
            let generation = self.computerInputReleaseGeneration
            let closing = req.command == OpenClawComputerCommand.act.rawValue && envelope.action == "__close_execution"
            let desktop = if let desktopAvailability {
                desktopAvailability
            } else {
                await MacDesktopAvailabilityCoordinator.shared
            }
            if closing {
                return await self.closeDesktopExecution(
                    req, executionId: envelope.executionId, desktop: desktop, desktopParent: desktopParent)
            }
            let provider = self.computerControlProvider()
            let action: OpenClawComputerActParams?
            do {
                action = provider == .peekaboo && req.command == OpenClawComputerCommand.act.rawValue
                    ? try Self.decodeParams(OpenClawComputerActParams.self, from: req.paramsJSON) : nil
            } catch {
                return Self.invalidDesktopParamsResponse(req)
            }
            let permit = try await desktop.admit(executionId: envelope.executionId)
            self.activeDesktopInvokes[req.id] = permit
            defer { self.activeDesktopInvokes.removeValue(forKey: req.id) }
            let services = await self.mainActorServices()
            let capabilities = Self.desktopCapabilities(
                provider: provider,
                action: action,
                viewer: desktopParent != nil)
            let requiresControl = capabilities.contains(.computerControl)
            if let error = await services.missingPermissions(
                capabilities,
                disabled: requiresControl && !self.computerControlEnabled() ? [.computerControl] : [])
            {
                await desktop.finishInvocation(permit)
                throw error
            }
            guard generation == self.computerInputReleaseGeneration, provider == self.computerControlProvider() else {
                await desktop.invalidate(permit, reason: "admission-retired")
                await desktop.finishInvocation(permit)
                return Self.errorResponse(
                    req, code: .unavailable, message: "UNAVAILABLE: computer control lifecycle changed")
            }
            let checkControl: @Sendable () throws -> Void = { [computerControlEnabled] in
                if requiresControl, !computerControlEnabled() {
                    throw PermissionManager.missingPermission([(.computerControl, .disabledInOpenClaw)])!
                }
            }
            let response: BridgeInvokeResponse
            do {
                try checkControl()
                try Task.checkCancellation()
                if provider == .cua {
                    guard let nodeHostWorker, await nodeHostWorker.supports(req.command) else {
                        await desktop.finishInvocation(permit)
                        return Self.errorResponse(
                            req, code: .unavailable, message: "UNAVAILABLE: selected CUA provider is not ready")
                    }
                    try await desktop.validate(permit)
                    guard generation == self.computerInputReleaseGeneration else {
                        await desktop.invalidate(permit, reason: "admission-retired")
                        throw MacDesktopAvailabilityCoordinator.AvailabilityError.executionClosed
                    }
                    try Task.checkCancellation()
                    try checkControl()
                    if let desktopParent {
                        response = await nodeHostWorker.invokeDesktopConsumer(req, parent: desktopParent)
                    } else {
                        response = await nodeHostWorker.invoke(req)
                    }
                } else {
                    try await desktop.validate(permit)
                    guard generation == self.computerInputReleaseGeneration else {
                        await desktop.invalidate(permit, reason: "admission-retired")
                        throw MacDesktopAvailabilityCoordinator.AvailabilityError.executionClosed
                    }
                    try Task.checkCancellation()
                    if let action {
                        response = try await self.handleComputerActInvoke(req, params: action, desktopPermit: permit)
                    } else {
                        response = try await self.handleScreenSnapshotInvoke(req, services: services) {
                            try desktop.validate(permit)
                            try checkControl()
                            try Task.checkCancellation()
                        }
                    }
                }
                do {
                    try await desktop.validate(permit)
                } catch {
                    guard desktopParent != nil, req.command == OpenClawComputerCommand.act.rawValue,
                          response.ok,
                          let receipt = try? Self.decodeParams(
                              OpenClawComputerActResult.self, from: response.payloadJSON),
                          receipt.ok
                    else { throw error }
                    await desktop.finishInvocation(permit)
                    return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: #"{"ok":true}"#)
                }
            } catch {
                if requiresControl, !self.computerControlEnabled() {
                    await desktop.invalidate(permit, reason: "computer-disabled")
                }
                await desktop.finishInvocation(permit)
                throw error
            }
            await desktop.finishInvocation(permit)
            // Withhold pixels after revocation, but never report an acknowledged click as undelivered.
            if desktopParent != nil, req.command == OpenClawScreenCommand.snapshot.rawValue {
                try checkControl()
            }
            return response
        } catch let error as OpenClawNodeError {
            return BridgeInvokeResponse(id: req.id, ok: false, error: error)
        } catch let error as MacDesktopAvailabilityCoordinator.AvailabilityError where
            desktopParent != nil && error == .locked
        {
            return Self.errorResponse(req, code: .desktopLocked, message: error.localizedDescription)
        } catch {
            return Self.errorResponse(req, code: .unavailable, message: error.localizedDescription)
        }
    }

    /// Closing must remain available after Computer Control is revoked.
    private func closeDesktopExecution(
        _ req: BridgeInvokeRequest,
        executionId: String?,
        desktop: MacDesktopAvailabilityCoordinator,
        desktopParent: MacNodeDesktopParent?) async -> BridgeInvokeResponse
    {
        guard let id = executionId else {
            return Self.errorResponse(
                req,
                code: .invalidRequest,
                message: "INVALID_REQUEST: executionId required")
        }
        guard let permit = await desktop.beginClose(
            executionId: id, reserveIfUnknown: desktopParent?.admissionSettled != true)
        else {
            return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: #"{"ok":true}"#)
        }
        await self.cancelDesktopInvokes(permits: [permit])
        let response: BridgeInvokeResponse = if self.computerControlProvider() == .cua, let nodeHostWorker {
            if let desktopParent {
                await nodeHostWorker.invokeDesktopConsumer(req, parent: desktopParent)
            } else {
                await nodeHostWorker.invoke(req)
            }
        } else {
            BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: #"{"ok":true}"#)
        }
        await desktop.finishClose(permit, succeeded: response.ok)
        return response
    }

    private func cancelDesktopInvokes(permits: [MacDesktopAvailabilityCoordinator.Permit]) async {
        let requests = self.activeDesktopInvokes.filter { permits.contains($0.value) }.map(\.key)
        for permit in permits {
            await self.cachedMainActorServices?.releaseExecutionInput(permit)
        }
        for request in requests {
            await self.nodeHostWorker?.cancel(invokeId: request)
        }
    }

    /// Native lock/expiry retires Computer work while leaving the Desktop stream available for login.
    func revokeDesktopExecutions(
        _ permits: [MacDesktopAvailabilityCoordinator.Permit],
        reason: String) async
    {
        let desktop = if let desktopAvailability {
            desktopAvailability
        } else {
            await MacDesktopAvailabilityCoordinator.shared
        }
        for permit in permits {
            guard await desktop.beginRevocationCleanup(permit) else { continue }
            await self.cancelDesktopInvokes(permits: [permit])
            var succeeded = true
            if self.computerControlProvider() == .cua, let nodeHostWorker, let executionId = permit.executionId {
                let params = ["action": "__close_execution", "executionId": executionId, "reason": reason]
                if let json = try? Self.encodePayload(params) {
                    let response = await nodeHostWorker.invoke(BridgeInvokeRequest(
                        id: UUID().uuidString, command: OpenClawComputerCommand.act.rawValue, paramsJSON: json))
                    succeeded = response.ok
                } else {
                    succeeded = false
                }
            }
            await desktop.finishRevocationCleanup(permit, succeeded: succeeded)
        }
    }

    private static let canvasCommands: Set<String> = [
        OpenClawCanvasCommand.present.rawValue,
        OpenClawCanvasCommand.hide.rawValue,
        OpenClawCanvasCommand.navigate.rawValue,
    ]

    private static func canvasCommandRejection(_ req: BridgeInvokeRequest) -> BridgeInvokeResponse? {
        guard req.command.hasPrefix("canvas.") else { return nil }
        guard self.canvasCommands.contains(req.command) else {
            return self.errorResponse(
                req,
                code: .invalidRequest,
                message: "INVALID_REQUEST: unknown command")
        }
        guard self.canvasEnabled() else {
            return BridgeInvokeResponse(
                id: req.id,
                ok: false,
                error:
                PermissionManager.missingPermission([(.canvas, .disabledInOpenClaw)]))
        }
        return nil
    }

    private func handleCodexThreadInvoke(_ req: BridgeInvokeRequest) async throws -> BridgeInvokeResponse {
        // Freeze native ownership before awaiting worker support so one invocation cannot switch owners.
        let nativeCatalogEnabled = self.codexThreadCatalogEnabled()
        if !nativeCatalogEnabled,
           let nodeHostWorker,
           await nodeHostWorker.supports(req.command)
        {
            return await nodeHostWorker.invoke(req)
        }
        guard nativeCatalogEnabled else {
            return Self.errorResponse(
                req,
                code: .unavailable,
                message: "UNAVAILABLE: Codex session catalog is disabled")
        }
        let request = req.command == MacNodeCodexThreadCatalogContract.listCommand
            ? self.codexThreadListRequest
            : self.codexThreadTurnsRequest
        let payload = try await request(req.paramsJSON)
        return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: payload)
    }

    private func handleClaudeSessionInvoke(_ req: BridgeInvokeRequest) async -> BridgeInvokeResponse {
        guard let nodeHostWorker, await nodeHostWorker.supports(req.command) else {
            return Self.errorResponse(
                req,
                code: .unavailable,
                message: "UNAVAILABLE: Claude session catalog is disabled")
        }
        let response = await nodeHostWorker.invoke(req)
        guard !response.ok, let error = response.error, error.code == .invalidRequest else {
            return response
        }
        // Plugin failures share one wire code; preserve the native catalog's errors without leaking file paths.
        let message = error.message.hasPrefix("Error: ") ? String(error.message.dropFirst(7)) : error.message
        let parameterError: String? = if message == "Claude session parameters must be valid JSON" ||
            message == "Claude session catalog parameters must be an object" ||
            message == "Claude session read parameters must be an object"
        {
            "parameters must be valid JSON objects"
        } else if message.hasPrefix("unknown Claude session ") {
            message
                .replacingOccurrences(of: "catalog parameter:", with: "parameter:")
                .replacingOccurrences(of: "read parameter:", with: "parameter:")
        } else if message.hasPrefix("limit must be an integer from 1 to ") ||
            [
                "threadId is invalid",
                "catalog cursor is invalid",
                "chat history cursor is invalid",
                "Claude session is unavailable",
            ].contains(message)
        {
            message
        } else {
            nil
        }
        if let parameterError {
            return Self.errorResponse(req, code: .invalidRequest, message: "INVALID_REQUEST: \(parameterError)")
        }
        if message == "Claude chat history page exceeded the safe scan limit" {
            return Self.errorResponse(
                req, code: .unavailable, message: "UNAVAILABLE: Claude session item exceeded the size limit")
        }
        return Self.errorResponse(
            req, code: .unavailable, message: "UNAVAILABLE: Claude session catalog is unavailable")
    }
}

// MARK: - Canvas command handling

extension MacNodeRuntime {
    private func handleCanvasInvoke(_ req: BridgeInvokeRequest) async throws -> BridgeInvokeResponse {
        switch req.command {
        case OpenClawCanvasCommand.present.rawValue, OpenClawCanvasCommand.navigate.rawValue:
            let target: String?
            let placement: CanvasPlacement?
            if req.command == OpenClawCanvasCommand.present.rawValue {
                let params = try Self.decodeOptionalParams(OpenClawCanvasPresentParams.self, from: req)
                target = params.url
                placement = params.placement.map {
                    CanvasPlacement(x: $0.x, y: $0.y, width: $0.width, height: $0.height)
                }
            } else {
                target = try Self.decodeParams(OpenClawCanvasNavigateParams.self, from: req.paramsJSON).url
                placement = nil
            }
            let effectiveURL = try await resolveCanvasTarget(target)
            let sessionKey = self.mainSessionKey
            try await MainActor.run {
                _ = try CanvasManager.shared.show(
                    sessionKey: sessionKey,
                    path: effectiveURL,
                    placement: placement)
            }
            return BridgeInvokeResponse(id: req.id, ok: true)
        case OpenClawCanvasCommand.hide.rawValue:
            let sessionKey = self.mainSessionKey
            await MainActor.run {
                CanvasManager.shared.hide(sessionKey: sessionKey)
            }
            return BridgeInvokeResponse(id: req.id, ok: true)
        default:
            return Self.errorResponse(req, code: .invalidRequest, message: "INVALID_REQUEST: unknown command")
        }
    }

    private func resolveCanvasTarget(_ rawTarget: String?) async throws -> String? {
        guard let target = rawTarget?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty else {
            return nil
        }
        if CanvasHostedURLResolver.isHostedTarget(target) {
            return try await self.canvasHostedSurfaceResolver.resolveTarget(target)?.absoluteString
        }
        guard CanvasHostedURLResolver.isAppLocalTarget(target) else {
            throw MacNodeCanvasTargetError.invalidTarget
        }
        return target
    }
}

private enum MacNodeCanvasTargetError: LocalizedError {
    case invalidTarget

    var errorDescription: String? {
        "INVALID_REQUEST: canvas target must be a hosted widget-document path or app-local Canvas URL"
    }
}

// MARK: - Device command handling

extension MacNodeRuntime {
    /// Enumeration needs only OpenClaw consent; other camera commands also need OS authorization.
    private func requireCameraAccess(_ osCapabilities: [Capability]) async throws {
        let services = await self.mainActorServices()
        if let error = await services.missingPermissions(
            [.cameraEnabled] + osCapabilities, disabled: Self.cameraEnabled() ? [] : [.cameraEnabled])
        {
            throw error
        }
    }

    private func handleCameraInvoke(_ req: BridgeInvokeRequest) async throws -> BridgeInvokeResponse {
        switch req.command {
        case OpenClawCameraCommand.snap.rawValue:
            let params = try Self.decodeOptionalParams(OpenClawCameraSnapParams.self, from: req)
            try await self.requireCameraAccess([.camera])
            let delayMs = min(10000, max(0, params.delayMs ?? 2000))
            let res = try await cameraCapture.snap(
                facing: params.facing ?? .front,
                maxWidth: params.maxWidth,
                quality: params.quality,
                deviceId: params.deviceId,
                delayMs: delayMs)
            struct SnapPayload: Encodable {
                var format: String
                var base64: String
                var width: Int
                var height: Int
            }
            let payload = try Self.encodePayload(SnapPayload(
                format: (params.format ?? .jpg).rawValue,
                base64: res.data.base64EncodedString(),
                width: Int(res.size.width),
                height: Int(res.size.height)))
            return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: payload)
        case OpenClawCameraCommand.clip.rawValue:
            let params = try Self.decodeOptionalParams(OpenClawCameraClipParams.self, from: req)
            let includeAudio = params.includeAudio ?? true
            try await self.requireCameraAccess(includeAudio ? [.camera, .microphone] : [.camera])
            let res = try await cameraCapture.clip(
                facing: params.facing ?? .front,
                durationMs: params.durationMs,
                includeAudio: includeAudio,
                deviceId: params.deviceId)
            defer { try? FileManager().removeItem(atPath: res.path) }
            guard let data = try Self.readInlineMedia(atPath: res.path) else {
                return Self.recordingPayloadTooLarge(req, hint: "reduce durationMs")
            }
            struct ClipPayload: Encodable {
                var format: String
                var base64: String
                var durationMs: Int
                var hasAudio: Bool
            }
            let payload = try Self.encodePayload(ClipPayload(
                format: (params.format ?? .mp4).rawValue,
                base64: data.base64EncodedString(),
                durationMs: res.durationMs,
                hasAudio: res.hasAudio))
            guard try Self.fitsGatewayFrame(payload, for: req) else {
                return Self.recordingPayloadTooLarge(req, hint: "reduce durationMs")
            }
            return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: payload)
        case OpenClawCameraCommand.list.rawValue:
            try await self.requireCameraAccess([])
            let devices = await cameraCapture.listDevices()
            let payload = try Self.encodePayload(["devices": devices])
            return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: payload)
        case OpenClawCameraCommand.ptzStatus.rawValue:
            try await self.requireCameraAccess([.camera])
            let params: OpenClawCameraPTZStatusParams
            do {
                params = try Self.decodeParams(OpenClawCameraPTZStatusParams.self, from: req.paramsJSON)
            } catch {
                throw CameraPTZError.invalidRequest("invalid camera.ptz.status params")
            }
            let payload = try await Self.encodePayload(self.cameraPTZ.status(deviceId: params.deviceId))
            return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: payload)
        case OpenClawCameraCommand.ptzControl.rawValue:
            try await self.requireCameraAccess([.camera])
            let params: OpenClawCameraPTZControlParams
            do {
                params = try Self.decodeParams(OpenClawCameraPTZControlParams.self, from: req.paramsJSON)
            } catch {
                throw CameraPTZError.invalidRequest("invalid camera.ptz.control params")
            }
            let payload = try await Self.encodePayload(self.cameraPTZ.control(params))
            return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: payload)
        default:
            return Self.errorResponse(req, code: .invalidRequest, message: "INVALID_REQUEST: unknown command")
        }
    }

    private func handleLocationInvoke(_ req: BridgeInvokeRequest) async throws -> BridgeInvokeResponse {
        let mode = Self.locationMode()
        let params = try Self.decodeOptionalParams(OpenClawLocationGetParams.self, from: req)
        let preciseAtRequest = Self.locationPreciseEnabled()
        let desired = params.desiredAccuracy ?? (preciseAtRequest ? .precise : .balanced)
        let services = await mainActorServices()
        if let error = await services.missingPermissions([.location], disabled: mode == .off ? [.location] : []) {
            throw error
        }
        let status = await services.locationAuthorizationStatus()
        let hasPermission = PermissionManager.isLocationAuthorized(
            status: status,
            requireAlways: mode == .always)
        if !hasPermission {
            throw PermissionManager.missingPermission([
                (.location, status == .notDetermined ? .notDetermined : .denied),
            ])!
        }
        do {
            let fix = try await services.currentLocation(
                desiredAccuracy: desired,
                maxAgeMs: params.maxAgeMs,
                timeoutMs: params.timeoutMs)
            let fullAccuracy = await services.locationAccuracyAuthorization() == .fullAccuracy
            let preciseEnabled = preciseAtRequest && Self.locationPreciseEnabled()
            let location = preciseEnabled ? fix : Self.approximateLocation(fix)
            let payload = OpenClawLocationPayload(
                lat: location.coordinate.latitude,
                lon: location.coordinate.longitude,
                accuracyMeters: location.horizontalAccuracy,
                altitudeMeters: location.verticalAccuracy >= 0 ? location.altitude : nil,
                speedMps: location.speed >= 0 ? location.speed : nil,
                headingDeg: location.course >= 0 ? location.course : nil,
                timestamp: ISO8601DateFormatter().string(from: location.timestamp),
                isPrecise: preciseEnabled && fullAccuracy,
                source: nil)
            let json = try Self.encodePayload(payload)
            return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: json)
        } catch MacNodeLocationService.Error.timeout {
            return Self.errorResponse(
                req,
                code: .unavailable,
                message: "LOCATION_TIMEOUT: no fix in time")
        } catch {
            return Self.errorResponse(
                req,
                code: .unavailable,
                message: "LOCATION_UNAVAILABLE: \(error.localizedDescription)")
        }
    }

    private func handleComputerActInvoke(
        _ req: BridgeInvokeRequest,
        params: OpenClawComputerActParams,
        desktopPermit: MacDesktopAvailabilityCoordinator.Permit) async throws -> BridgeInvokeResponse
    {
        guard self.computerControlEnabled() else {
            throw PermissionManager.missingPermission([(.computerControl, .disabledInOpenClaw)])!
        }
        let releaseGenerationAtStart = self.computerInputReleaseGeneration
        let services = await mainActorServices()
        guard self.computerInputReleaseGeneration == releaseGenerationAtStart else {
            return Self.errorResponse(
                req,
                code: .unavailable,
                message: "UNAVAILABLE: computer control lifecycle changed")
        }
        try Task.checkCancellation()
        do {
            let result = try await services.performComputerAct(
                params,
                lifecycleGeneration: releaseGenerationAtStart,
                desktopPermit: desktopPermit)
            let payload = try Self.encodePayload(result)
            return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: payload)
        } catch let error as ComputerActionService.ComputerActionError {
            let (code, message): (OpenClawNodeErrorCode, String) = switch error {
            case .accessibilityNotTrusted:
                throw PermissionManager.missingPermission([(.accessibility, .notDetermined)])!
            case .accessibilityGrantMayBeStale:
                throw PermissionManager.missingPermission([(.accessibility, .staleGrant)])!
            case .postEventAccessDenied:
                throw PermissionManager.missingPermission([(.eventPosting, .denied)])!
            case .noDisplays, .invalidScreenIndex, .missingDisplayFrameId, .displayFrameChanged,
                 .missingCoordinate, .coordinateOutOfBounds, .invalidReferenceWidth, .missingKeys,
                 .emptyText, .invalidScroll, .invalidModifier, .buttonAlreadyHeld, .buttonNotHeld,
                 .invalidRequest, .staleObservation, .unsupportedAction:
                (
                    .invalidRequest,
                    error.localizedDescription.hasPrefix("COMPUTER_")
                        ? error.localizedDescription
                        : "INVALID_REQUEST: \(error.localizedDescription)")
            case .eventCreationFailed, .lifecycleChanged, .refused:
                (
                    .unavailable,
                    error.localizedDescription.hasPrefix("COMPUTER_")
                        ? error.localizedDescription
                        : "UNAVAILABLE: \(error.localizedDescription)")
            }
            return Self.errorResponse(req, code: code, message: message)
        }
    }

    private func handleScreenRecordInvoke(_ req: BridgeInvokeRequest) async throws -> BridgeInvokeResponse {
        let params = try Self.decodeOptionalParams(OpenClawScreenRecordParams.self, from: req)
        if let format = params.format?.lowercased(), !format.isEmpty, format != "mp4" {
            return Self.errorResponse(
                req,
                code: .invalidRequest,
                message: "INVALID_REQUEST: screen format must be mp4")
        }
        let services = await mainActorServices()
        if let error = await services.missingPermissions([.screenRecording], disabled: []) { throw error }
        let res = try await services.recordScreen(
            screenIndex: params.screenIndex,
            durationMs: params.durationMs,
            fps: params.fps,
            includeAudio: params.includeAudio)
        defer { try? FileManager().removeItem(atPath: res.path) }
        guard let data = try Self.readInlineMedia(atPath: res.path) else {
            return Self.recordingPayloadTooLarge(req, hint: "reduce durationMs or fps")
        }
        struct ScreenPayload: Encodable {
            var format: String
            var base64: String
            var durationMs: Int
            var fps: Double
            var screenIndex: Int?
            var hasAudio: Bool
        }
        let payload = try Self.encodePayload(ScreenPayload(
            format: "mp4",
            base64: data.base64EncodedString(),
            durationMs: res.durationMs,
            fps: res.fps,
            screenIndex: params.screenIndex,
            hasAudio: res.hasAudio))
        guard try Self.fitsGatewayFrame(payload, for: req) else {
            return Self.recordingPayloadTooLarge(req, hint: "reduce durationMs or fps")
        }
        return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: payload)
    }

    private func handleScreenSnapshotInvoke(
        _ req: BridgeInvokeRequest,
        services: any MacNodeRuntimeMainActorServices,
        checkScopeAllowed: @MainActor @Sendable () throws -> Void) async throws -> BridgeInvokeResponse
    {
        let params: MacNodeScreenSnapshotParams
        if let paramsJSON = req.paramsJSON {
            do {
                params = try Self.decodeParams(MacNodeScreenSnapshotParams.self, from: paramsJSON)
            } catch {
                return Self.invalidDesktopParamsResponse(req)
            }
        } else {
            params = MacNodeScreenSnapshotParams()
        }
        let capturedAtMs = Int64(Date().timeIntervalSince1970 * 1000)
        let res: ScreenSnapshotResult
        do {
            res = try await services.snapshotScreen(
                screenIndex: params.screenIndex,
                maxWidth: params.maxWidth,
                quality: params.quality,
                format: params.format,
                checkScopeAllowed: checkScopeAllowed)
        } catch let error as OpenClawNodeError {
            throw error
        } catch ScreenSnapshotService.ScreenSnapshotError.noDisplays {
            return Self.errorResponse(
                req,
                code: .invalidRequest,
                message: "INVALID_REQUEST: no displays available for screen snapshot")
        } catch let ScreenSnapshotService.ScreenSnapshotError.invalidScreenIndex(idx) {
            return Self.errorResponse(
                req,
                code: .invalidRequest,
                message: "INVALID_REQUEST: invalid screen index \(idx)")
        } catch {
            return Self.errorResponse(
                req,
                code: .unavailable,
                message: "UNAVAILABLE: screen snapshot failed")
        }
        if res.data.count > Self.maxInlineMediaRawBytes {
            return Self.screenSnapshotPayloadTooLarge(req)
        }
        struct ScreenSnapshotPayload: Encodable {
            var format: String
            var base64: String
            var displayFrameId: String
            var width: Int
            var height: Int
            var screenIndex: Int?
            var capturedAtMs: Int64
        }
        let payload = try Self.encodePayload(ScreenSnapshotPayload(
            format: res.format.rawValue,
            base64: res.data.base64EncodedString(),
            displayFrameId: res.displayFrameId,
            width: res.width,
            height: res.height,
            screenIndex: params.screenIndex,
            capturedAtMs: capturedAtMs))
        guard try Self.fitsGatewayFrame(payload, for: req) else {
            return Self.screenSnapshotPayloadTooLarge(req)
        }
        return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: payload)
    }

    private func mainActorServices() async -> any MacNodeRuntimeMainActorServices {
        if let cachedMainActorServices {
            return cachedMainActorServices
        }
        let task: Task<any MacNodeRuntimeMainActorServices, Never>
        if let initializationTask = mainActorServicesInitializationTask {
            task = initializationTask
        } else {
            let makeMainActorServices = self.makeMainActorServices
            let initializationTask = Task {
                await makeMainActorServices()
            }
            self.mainActorServicesInitializationTask = initializationTask
            task = initializationTask
        }
        let services = await task.value
        self.cachedMainActorServices = services
        self.mainActorServicesInitializationTask = nil
        return services
    }

    /// Releases any synthetic input the computer.act service is still holding
    /// (a left_mouse_down without its matching up) on lifecycle transitions:
    /// node disconnect, node stop, or Computer Control disabled. Uses the cached
    /// services directly so it never spins up services just to release nothing.
    func releaseHeldComputerInput() async {
        self.computerInputReleaseGeneration &+= 1
        let lifecycleGeneration = self.computerInputReleaseGeneration
        await self.cachedMainActorServices?.releaseHeldInput(
            lifecycleGeneration: lifecycleGeneration)
    }

    func shutdown() async {
        await self.codexThreadCatalogClient.shutdown()
        if let windowObservationDirectory {
            WindowObservationArtifacts.removeAll(in: windowObservationDirectory)
        }
    }
}

// MARK: - Native system notifications

extension MacNodeRuntime {
    private func handleSystemNotify(_ req: BridgeInvokeRequest) async throws -> BridgeInvokeResponse {
        let params = try Self.decodeParams(OpenClawSystemNotifyParams.self, from: req.paramsJSON)
        let title = params.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let body = params.body.trimmingCharacters(in: .whitespacesAndNewlines)
        if title.isEmpty, body.isEmpty {
            return Self.errorResponse(req, code: .invalidRequest, message: "INVALID_REQUEST: empty notification")
        }

        let delivery = params.delivery ?? .system

        if delivery != .overlay {
            let services = await self.mainActorServices()
            let missing = await services.missingPermissions([.notifications], disabled: [])
            if let missing, delivery == .system { throw missing }
            if missing == nil, await NotificationManager().send(
                title: title,
                body: body,
                sound: params.sound,
                priority: params.priority,
                requestPermission: false) == .sent
            {
                return BridgeInvokeResponse(id: req.id, ok: true)
            }
            try Task.checkCancellation()
            if delivery == .system {
                throw PermissionManager.missingPermission([(.notifications, .denied)])!
            }
        }
        try await MainActor.run {
            try Task.checkCancellation()
            NotifyOverlayController.shared.present(title: title, body: body)
        }
        return BridgeInvokeResponse(id: req.id, ok: true)
    }
}

// MARK: - Shared command support

extension MacNodeRuntime {
    private static func invalidDesktopParamsResponse(_ req: BridgeInvokeRequest) -> BridgeInvokeResponse {
        if req.command == OpenClawScreenCommand.snapshot.rawValue {
            return self.errorResponse(
                req, code: .invalidRequest, message: "INVALID_REQUEST: invalid screen snapshot params")
        }
        return self.errorResponse(req, code: .invalidRequest, message: "INVALID_REQUEST: invalid computer.act params")
    }

    private static func decodeParams<T: Decodable>(_ type: T.Type, from json: String?) throws -> T {
        guard let json else {
            throw NSError(domain: "Gateway", code: 20, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_REQUEST: paramsJSON required",
            ])
        }
        return try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    /// Omitted params select command defaults; supplied params that fail to decode never fall back to them.
    private static func decodeOptionalParams<T: Decodable>(_ type: T.Type, from req: BridgeInvokeRequest) throws -> T {
        do {
            return try self.decodeParams(type, from: req.paramsJSON ?? "{}")
        } catch {
            throw OpenClawNodeError(code: .invalidRequest, message: "INVALID_REQUEST: invalid \(req.command) params")
        }
    }

    private static func encodePayload(_ obj: some Encodable) throws -> String {
        try String(bytes: JSONEncoder().encode(obj), encoding: .utf8)!
    }

    /// Stats before reading so oversized recordings never allocate file data plus base64.
    private static func readInlineMedia(atPath path: String) throws -> Data? {
        let size = try FileManager().attributesOfItem(atPath: path)[.size] as? Int ?? 0
        return size > self.maxInlineMediaRawBytes ? nil : try Data(contentsOf: URL(fileURLWithPath: path))
    }

    /// The Gateway closes the node socket on frames above its limit, losing the result.
    private static func fitsGatewayFrame(_ payloadJSON: String, for req: BridgeInvokeRequest) throws -> Bool {
        try self.projectedOuterFrameBytes(forPayloadJSON: payloadJSON, requestId: req.id, nodeId: req.nodeId) <=
            self.maxGatewayPayloadBytes
    }

    private static func recordingPayloadTooLarge(_ req: BridgeInvokeRequest, hint: String) -> BridgeInvokeResponse {
        self.errorResponse(req, code: .unavailable, message: "UNAVAILABLE: \(req.command) payload too large; \(hint)")
    }

    private static func screenSnapshotPayloadTooLarge(_ req: BridgeInvokeRequest) -> BridgeInvokeResponse {
        self.errorResponse(
            req,
            code: .unavailable,
            message: "UNAVAILABLE: screen snapshot payload too large; reduce maxWidth or use jpeg")
    }

    private nonisolated static func canvasEnabled() -> Bool {
        AppDefaults.standard.object(forKey: canvasEnabledKey) as? Bool ?? true
    }

    private nonisolated static func cameraEnabled() -> Bool {
        AppDefaults.standard.object(forKey: cameraEnabledKey) as? Bool ?? false
    }

    private nonisolated static func locationMode() -> OpenClawLocationMode {
        let raw = AppDefaults.standard.string(forKey: locationModeKey) ?? "off"
        return OpenClawLocationMode(rawValue: raw) ?? .off
    }

    private nonisolated static func locationPreciseEnabled() -> Bool {
        if AppDefaults.standard.object(forKey: locationPreciseKey) == nil {
            return true
        }
        return AppDefaults.standard.bool(forKey: locationPreciseKey)
    }

    private nonisolated static func approximateLocation(_ fix: CLLocation) -> CLLocation {
        let latitudeStep = 0.02
        let latitude = (fix.coordinate.latitude / latitudeStep).rounded() * latitudeStep
        let longitudeStep = latitudeStep / max(cos(latitude * .pi / 180), latitudeStep)
        let longitude = (fix.coordinate.longitude / longitudeStep).rounded() * longitudeStep
        return CLLocation(
            coordinate: CLLocationCoordinate2D(latitude: latitude, longitude: min(180, max(-180, longitude))),
            altitude: 0,
            horizontalAccuracy: fix.horizontalAccuracy < 0 ? -1 : max(fix.horizontalAccuracy + 1600, 2000),
            verticalAccuracy: -1,
            timestamp: fix.timestamp)
    }

    private static func errorResponse(
        _ req: BridgeInvokeRequest,
        code: OpenClawNodeErrorCode,
        message: String) -> BridgeInvokeResponse
    {
        BridgeInvokeResponse(
            id: req.id,
            ok: false,
            error: OpenClawNodeError(code: code, message: message))
    }
}
