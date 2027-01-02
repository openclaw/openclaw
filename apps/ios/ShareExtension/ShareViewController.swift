import Foundation
import ImageIO
import Intents
import LinkPresentation
import OpenClawKit
import OpenClawProtocol
import os
import PDFKit
import UIKit
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
    private struct ShareAttachment: Codable {
        var type: String
        var mimeType: String
        var fileName: String
        var content: String
    }

    /// Keeps the encoded payload with its preview so the compose card can show
    /// thumbnails without re-decoding base64 content.
    private struct LoadedAttachment {
        var payload: ShareAttachment
        var preview: UIImage?
        /// For documents: kind, page count and size, as the card shows them.
        var detail: String?
    }

    private struct ExtractedShareContent {
        var payload: SharedContentPayload
        var attachments: [LoadedAttachment]
        var attachmentSummary: ShareAttachmentSummary
        var documentTooLarge: Bool = false
        var attachmentError: ShareImageProcessor.ProcessError?
    }

    private let logger = Logger(subsystem: "ai.openclawfoundation.app", category: "ShareExtension")
    private let composeView = ShareComposeView()
    private var draftTask: Task<Void, Never>?
    private var isSending = false
    private var sendIdentity = ShareSendIdentity()
    private var pendingAttachments: [ShareAttachment] = []
    private var sharedPayload = SharedContentPayload(title: nil, url: nil, text: nil)
    /// nil while "New Session" is chosen.
    private var selectedSessionKey: String?
    private var homeSessionKey: String?
    private var homeAgentID: String?
    private lazy var newSessionKey = ShareDestinationPlan.newSessionKey(agentID: self.homeAgentID)
    private var linkMetadataProvider: LPMetadataProvider?
    /// Keep omission state controller-owned so send cannot bypass the disabled UI.
    private var attachmentBlockReason: ShareAttachmentBlockReason?

    override func loadView() {
        self.view = self.composeView
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        self.composeView.onSend = { [weak self] in self?.handleSendTap() }
        self.composeView.onCancel = { [weak self] in
            self?.finish()
        }
        self.composeView.onSelectDestination = { [weak self] key in
            self?.selectedSessionKey = key
        }
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        if let screen = self.view.window?.windowScene?.screen {
            self.preferredContentSize = CGSize(width: screen.bounds.width, height: 420)
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard self.draftTask == nil else { return }
        self.draftTask = Task { await self.prepareDraft() }
    }

    private func finish() {
        self.draftTask?.cancel()
        self.linkMetadataProvider?.cancel()
        self.extensionContext?.completeRequest(returningItems: nil)
    }

    private func prepareDraft() async {
        guard !Task.isCancelled else { return }
        ShareGatewayRelaySettings.saveLastEvent("Share opened.")
        self.composeView.apply(.preparing)
        var config = ShareGatewayRelaySettings.loadConfig()
        var recent: ShareRecentDestinations?
        if let initialConfig = config {
            recent = await ShareGatewayRelaySettings
                .loadRecentDestinations(gatewayStableID: initialConfig.gatewayStableID)
            guard !Task.isCancelled else { return }
            if !ShareGatewayRelaySettings.isCurrentDestinationRoute(initialConfig) {
                config = ShareGatewayRelaySettings.loadConfig()
                recent = nil
            }
        }
        var addressed: IOSShareSuggestion?
        if let intent = self.extensionContext?.intent {
            do {
                addressed = try Self.addressedSuggestion(intent, config: config)
            } catch {
                self.configureDestination(config: config, addressed: nil, recent: recent)
                self.composeView.apply(.blocked(error.localizedDescription))
                return
            }
        }
        self.configureDestination(config: config, addressed: addressed, recent: recent)
        let extracted = await self.extractSharedContent()
        guard !Task.isCancelled else { return }
        let payload = extracted.payload
        self.sharedPayload = payload
        self.pendingAttachments = extracted.attachments.map(\.payload)
        self.attachmentBlockReason = ShareAttachmentBlockReason.resolve(
            hasImageProcessingError: extracted.attachmentError != nil,
            documentTooLarge: extracted.documentTooLarge,
            summary: extracted.attachmentSummary)
        let draft = ShareDraftComposer.draft(from: payload)
        self.composeView.setDraft(draft)
        let preview = Self.preview(payload: payload, attachments: extracted.attachments)
        self.composeView.setAttachment(preview)
        if let blockReason = self.attachmentBlockReason {
            self.applyAttachmentBlockReason(blockReason)
        } else if draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            self.composeView.apply(.ready)
            ShareGatewayRelaySettings.saveLastEvent("Share ready: waiting for message input.")
        } else {
            self.composeView.apply(.ready)
            ShareGatewayRelaySettings.saveLastEvent("Share ready: draft prepared.")
        }
        // Focus only once the field is editable, or the keyboard never comes up.
        self.composeView.focusDraft()
        if case .link = preview, let url = payload.url {
            await self.loadLinkImage(for: url)
        }
    }

    /// The sheet sends to the agent's main chat unless the person picks another session.
    private func configureDestination(
        config: ShareGatewayRelayConfig?,
        addressed: IOSShareSuggestion?,
        recent: ShareRecentDestinations?)
    {
        guard let homeKey = addressed?.contact.sessionKey ?? config?.sessionKey else {
            self.composeView.setRecipient(.app)
            self.composeView.setDestinations([], selectedKey: nil)
            return
        }
        self.homeSessionKey = homeKey
        self.selectedSessionKey = homeKey
        let recentAgent = ShareDestinationPlan.sharesAgent(homeKey: homeKey, recent: recent) ? recent : nil
        self.homeAgentID = ShareDestinationPlan.homeAgentID(homeKey: homeKey, recent: recent)
        let contact = addressed?.contact ?? config?.contact.flatMap { contact in
            ShareDestinationPlan.agentID(of: contact.sessionKey) == self.homeAgentID ? contact : nil
        }
        self.composeView.setRecipient(ShareRecipientLook.resolve(
            contactName: contact?.name,
            contactAvatar: contact?.avatar,
            recent: recentAgent))
        self.composeView.setDestinations(
            ShareDestinationPlan.choices(homeKey: homeKey, recent: recent),
            selectedKey: homeKey)
    }

    private static func preview(
        payload: SharedContentPayload,
        attachments: [LoadedAttachment]) -> ShareAttachmentPreview?
    {
        if let document = attachments.first(where: { $0.payload.type == "file" }) {
            return .document(
                name: document.payload.fileName,
                detail: document.detail ?? "",
                firstPage: document.preview)
        }
        let photos = attachments.compactMap(\.preview)
        if !photos.isEmpty {
            return .photos(photos)
        }
        guard let url = payload.url else { return nil }
        let host = url.host().map { $0.hasPrefix("www.") ? String($0.dropFirst(4)) : $0 } ?? url.absoluteString
        let title = payload.title?.trimmingCharacters(in: .whitespacesAndNewlines).trimmedNonEmpty ?? host
        return .link(title: title, domain: host)
    }

    /// One light request for the page's preview image. The card is already complete without it.
    private func loadLinkImage(for url: URL) async {
        let provider = LPMetadataProvider()
        provider.timeout = 8
        self.linkMetadataProvider = provider
        defer { self.linkMetadataProvider = nil }
        guard let metadata = try? await provider.startFetchingMetadata(for: url),
              !Task.isCancelled,
              let itemProvider = metadata.imageProvider ?? metadata.iconProvider,
              let data = await self.loadDataValue(from: itemProvider, typeIdentifier: UTType.image.identifier),
              !Task.isCancelled,
              let image = Self.previewImage(from: data)
        else { return }
        self.composeView.setLinkImage(image)
    }

    private func handleSendTap() {
        guard !self.isSending else { return }
        Task { await self.sendCurrentDraft() }
    }

    private func sendCurrentDraft() async {
        if let blockReason = self.attachmentBlockReason {
            self.applyAttachmentBlockReason(blockReason)
            return
        }
        let trimmed = ShareDraftComposer.message(draft: self.composeView.draftText, payload: self.sharedPayload)
        guard !trimmed.isEmpty || !self.pendingAttachments.isEmpty else {
            ShareGatewayRelaySettings.saveLastEvent("Share blocked: message is empty.")
            self.composeView.apply(.failed(NSLocalizedString(
                "Message is empty.",
                comment: "Share extension empty message status")))
            return
        }

        self.isSending = true
        self.composeView.apply(.sending)
        ShareGatewayRelaySettings.saveLastEvent("Sending to gateway…")
        do {
            try await self.sendMessageToGateway(
                trimmed,
                attachments: self.pendingAttachments,
                sessionKey: self.selectedSessionKey ?? self.newSessionKey)
            ShareGatewayRelaySettings.saveLastEvent(
                "Sent to gateway (\(trimmed.count) chars, \(self.pendingAttachments.count) attachment(s)).")
            self.composeView.apply(.sent)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            // Give the success state a visible beat before the sheet dismisses.
            try? await Task.sleep(for: .milliseconds(600))
            self.finish()
        } catch {
            self.logger.error("share send failed reason=\(error.localizedDescription, privacy: .public)")
            ShareGatewayRelaySettings.saveLastEvent("Send failed: \(error.localizedDescription)")
            self.isSending = false
            self.composeView.apply(.failed(String(
                format: NSLocalizedString("Send failed: %@", comment: "Share extension failure status"),
                error.localizedDescription)))
        }
    }

    private func sendMessageToGateway(
        _ message: String,
        attachments: [ShareAttachment],
        sessionKey: String) async throws
    {
        guard let config = ShareGatewayRelaySettings.loadConfigDiscardingUnscopedDeviceAuth() else {
            throw Self.gatewayError(10, message: NSLocalizedString(
                "OpenClaw is not connected to a gateway yet.",
                comment: "Share extension missing gateway error"))
        }
        guard config.requiresForegroundSignIn != true else {
            throw NSError(
                domain: "OpenClawShare",
                code: 12,
                userInfo: [NSLocalizedDescriptionKey: NSLocalizedString(
                    "This gateway uses Cloudflare Access. Open OpenClaw and send from the app; your share stays here.",
                    comment: "Share extension foreground browser sign-in requirement")])
        }
        guard let url = URL(string: config.gatewayURLString) else {
            throw Self.gatewayError(11, message: NSLocalizedString(
                "Invalid saved gateway URL.",
                comment: "Share extension invalid gateway error"))
        }

        let addressed = try self.extensionContext?.intent.map { try Self.addressedSuggestion($0, config: config) }
        let gateway = GatewayNodeSession()
        defer {
            Task { await gateway.disconnect() }
        }
        try await gateway.connect(
            url: url,
            credentials: GatewayNodeSessionCredentials(
                token: config.token,
                password: config.password),
            connectOptions: ShareGatewayRelaySettings.connectOptions(gatewayStableID: config.gatewayStableID),
            sessionBox: ShareGatewayRelaySettings.webSocketSessionBox(
                tlsFingerprintSHA256: config.tlsFingerprintSHA256,
                requiresSystemTrust: config.basicProxyLogin != nil),
            extraHeadersProvider: { try ShareGatewayRelaySettings.currentCustomHeaders(for: config) },
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { req in
                BridgeInvokeResponse(
                    id: req.id,
                    ok: false,
                    error: OpenClawNodeError(
                        code: .invalidRequest,
                        message: "share extension does not support node invoke"))
            })

        struct AgentRequestPayload: Codable {
            var message: String
            var sessionKey: String?
            var thinking: String
            var deliver: Bool
            var attachments: [ShareAttachment]?
            var receipt: Bool
            var receiptText: String?
            var to: String?
            var channel: String?
            var timeoutSeconds: Int?
            var idempotencyKey: String
        }

        let deliveryChannel = config.deliveryChannel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let deliveryTo = config.deliveryTo?.trimmingCharacters(in: .whitespacesAndNewlines)
        let canDeliverToRoute = ShareDestinationPlan.deliversToSavedRoute(
            selectedKey: sessionKey,
            routeSessionKey: config.sessionKey,
            isAddressed: addressed != nil) && (deliveryChannel?.isEmpty == false) && (deliveryTo?.isEmpty == false)

        let params = AgentRequestPayload(
            message: message,
            sessionKey: sessionKey,
            thinking: "low",
            deliver: canDeliverToRoute,
            attachments: attachments.isEmpty ? nil : attachments,
            receipt: canDeliverToRoute,
            receiptText: canDeliverToRoute ? "Just received your iOS share + request, working on it." : nil,
            to: canDeliverToRoute ? deliveryTo : nil,
            channel: canDeliverToRoute ? deliveryChannel : nil,
            timeoutSeconds: nil,
            idempotencyKey: self.sendIdentity.key(message: message, sessionKey: sessionKey))
        let data = try JSONEncoder().encode(params)
        let json = String(bytes: data, encoding: .utf8)!
        let eventData = try JSONEncoder().encode(NodeEventParams(event: "agent.request", payloadjson: json))
        let nodeEventParams = String(bytes: eventData, encoding: .utf8)!
        let result = try await gateway.request(method: "node.event", paramsJSON: nodeEventParams, timeoutSeconds: 25)
        try ShareSendAdmissionError.requireAccepted(result)
        // Share suggestions point to the main chat, so only sends to that chat are donated to iOS.
        if let addressed {
            if sessionKey == addressed.contact.sessionKey { addressed.donate() }
        } else if let suggestion = IOSShareSuggestion(config),
                  sessionKey == config.sessionKey,
                  config.sessionKey == suggestion.contact.sessionKey || !config.sessionKey.hasPrefix("agent:")
        {
            suggestion.donate()
        }
    }

    private static func addressedSuggestion(
        _ intent: INIntent,
        config: ShareGatewayRelayConfig?) throws -> IOSShareSuggestion
    {
        guard let suggestion = IOSShareSuggestion(intent: intent, config: config)
        else {
            throw self.gatewayError(13, message: NSLocalizedString(
                "This suggestion is out of date. Close this sheet, then share to OpenClaw instead.",
                comment: "A stale share suggestion; choose the app from the share sheet instead"))
        }
        return suggestion
    }

    private static func gatewayError(_ code: Int, message: String) -> NSError {
        NSError(domain: "OpenClawShare", code: code, userInfo: [NSLocalizedDescriptionKey: message])
    }

    private func extractSharedContent() async -> ExtractedShareContent {
        guard let items = self.extensionContext?.inputItems as? [NSExtensionItem] else {
            return ExtractedShareContent(
                payload: SharedContentPayload(title: nil, url: nil, text: nil),
                attachments: [],
                attachmentSummary: ShareAttachmentSummary(),
                attachmentError: nil)
        }

        let providerContent = await ShareContentExtractor.extract(from: items)
        var attachments: [LoadedAttachment] = []
        var attachmentSummary = providerContent.attachmentSummary
        var attachmentError: ShareImageProcessor.ProcessError?
        let maxImageAttachments = 3

        for provider in providerContent.imageProviders.prefix(maxImageAttachments) {
            guard attachmentError == nil else { break }
            do {
                let attachment = try await self.loadImageAttachment(
                    from: provider,
                    index: attachments.count)
                attachments.append(attachment)
            } catch {
                attachmentError = error as? ShareImageProcessor.ProcessError ?? .encodeFailed
            }
        }
        attachmentSummary.acceptedImageCount = attachments.count
        for document in providerContent.documents {
            let summary = Self.documentSummary(document)
            attachments.append(LoadedAttachment(
                payload: ShareAttachment(
                    type: "file",
                    mimeType: document.mimeType,
                    fileName: document.fileName,
                    content: document.data.base64EncodedString()),
                preview: summary.firstPage,
                detail: summary.detail))
        }
        return ExtractedShareContent(
            payload: providerContent.payload,
            attachments: attachments,
            attachmentSummary: attachmentSummary,
            documentTooLarge: providerContent.documentTooLarge,
            attachmentError: attachmentError)
    }

    private func loadImageAttachment(from provider: NSItemProvider, index: Int) async throws -> LoadedAttachment {
        let imageUTI = provider.registeredTypeIdentifiers.first {
            UTType($0)?.conforms(to: .image) == true
        } ?? UTType.image.identifier
        guard let rawData = await self.loadDataValue(from: provider, typeIdentifier: imageUTI) else {
            throw ShareImageProcessor.ProcessError.invalidImage
        }

        let data = try await Task.detached(priority: .userInitiated) {
            try ShareImageProcessor.processForUpload(data: rawData)
        }.value
        guard let preview = Self.previewImage(from: data) else {
            throw ShareImageProcessor.ProcessError.invalidImage
        }

        return LoadedAttachment(
            payload: ShareAttachment(
                type: "image",
                mimeType: "image/jpeg",
                fileName: "shared-image-\(index + 1).jpg",
                content: data.base64EncodedString()),
            preview: preview)
    }

    /// The file is already in memory (5 MB at most); PDFKit reads its page count and draws page one small.
    private static func documentSummary(_ document: ShareDocument) -> (detail: String, firstPage: UIImage?) {
        let size = ByteCountFormatter.string(fromByteCount: Int64(document.data.count), countStyle: .file)
        let kind = (document.fileName as NSString).pathExtension.uppercased()
        guard document.mimeType == "application/pdf", let pdf = PDFDocument(data: document.data) else {
            return ([kind.trimmedNonEmpty, size].compactMap(\.self).joined(separator: " · "), nil)
        }
        // The plural forms live in the extension's own catalog; the app catalog holds plain strings only.
        let pages = String.localizedStringWithFormat(
            NSLocalizedString(
                "%lld pages",
                tableName: "ShareExtension",
                comment: "Share extension PDF page count"),
            Int64(pdf.pageCount))
        let firstPage = pdf.page(at: 0)?.thumbnail(of: CGSize(width: 102, height: 132), for: .mediaBox)
        return (["PDF", pages, size].joined(separator: " · "), firstPage)
    }

    private func applyAttachmentBlockReason(_ blockReason: ShareAttachmentBlockReason) {
        switch blockReason {
        case .documentTooLarge:
            self.composeView.apply(.blocked(NSLocalizedString(
                "This file is larger than 5 MB. Share a smaller file.",
                comment: "Share extension document size limit")))
        case .imageProcessingFailed:
            ShareGatewayRelaySettings.saveLastEvent("Share blocked: image processing failed.")
            self.composeView.apply(.blocked(NSLocalizedString(
                "The shared image could not be prepared.",
                comment: "Share extension image processing failure")))
        case let .omitted(message):
            ShareGatewayRelaySettings.saveLastEvent("Share blocked: attachment(s) omitted.")
            self.composeView.apply(.blocked(message))
        }
    }

    /// Previews are retained for the sheet's lifetime. ImageIO decodes straight to the 336 px
    /// thumbnail, so a preview never holds a full-size bitmap in the extension's memory.
    private static func previewImage(from data: Data) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(
            data as CFData,
            [kCGImageSourceShouldCache: false] as CFDictionary),
            let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 336,
                kCGImageSourceShouldCacheImmediately: true,
            ] as CFDictionary)
        else { return nil }
        return UIImage(cgImage: image)
    }

    private func loadDataValue(from provider: NSItemProvider, typeIdentifier: String) async -> Data? {
        await withCheckedContinuation { continuation in
            provider.loadDataRepresentation(forTypeIdentifier: typeIdentifier) { data, _ in
                continuation.resume(returning: data)
            }
        }
    }
}
