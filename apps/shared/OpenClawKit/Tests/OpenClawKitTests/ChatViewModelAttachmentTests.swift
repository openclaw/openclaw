import CoreGraphics
import Foundation
import ImageIO
import OpenClawKit
import UniformTypeIdentifiers
import XCTest
@testable import OpenClawChatUI

private actor AttachmentSendCapture {
    private(set) var attachments: [OpenClawChatAttachmentPayload] = []
    private(set) var message: String?
    private(set) var sends = 0
    let sent = AttachmentGate()

    func store(_ attachments: [OpenClawChatAttachmentPayload], message: String) async {
        self.attachments = attachments
        self.message = message
        self.sends += 1
        await self.sent.signalEntered()
    }

    func count() -> Int {
        self.attachments.count
    }

    func sendCount() -> Int {
        self.sends
    }

    func first() -> OpenClawChatAttachmentPayload? {
        self.attachments.first
    }
}

private enum AttachmentRouteLeaseAvailability: Sendable {
    case available
    case unsupported
    case indeterminate
}

private actor AttachmentRouteLeasePlan {
    private var availability: [AttachmentRouteLeaseAvailability]

    init(_ availability: [AttachmentRouteLeaseAvailability]) {
        self.availability = availability
    }

    func next() -> AttachmentRouteLeaseAvailability {
        guard self.availability.count > 1 else {
            return self.availability.first ?? .available
        }
        return self.availability.removeFirst()
    }
}

private actor AttachmentGate {
    private var entered = false
    private var released = false
    private var continuation: CheckedContinuation<Void, Never>?
    private var arrivalWaiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        self.signalEntered()
        guard !self.released else { return }
        await withCheckedContinuation { continuation in
            self.continuation = continuation
        }
    }

    func signalEntered() {
        self.entered = true
        let waiters = self.arrivalWaiters
        self.arrivalWaiters.removeAll()
        for waiter in waiters {
            waiter.resume()
        }
    }

    func waitUntilEntered() async {
        guard !self.entered else { return }
        await withCheckedContinuation { self.arrivalWaiters.append($0) }
    }

    func release() {
        self.released = true
        self.continuation?.resume()
        self.continuation = nil
    }
}

@MainActor
private final class AttachmentOwnerActivity {
    var isActive = true
}

private struct AttachmentProcessingTransport: OpenClawChatTransport {
    var limits: GatewayAttachmentLimits?

    func attachmentLimits() async -> GatewayAttachmentLimits? {
        self.limits
    }

    let capture: AttachmentSendCapture?
    let healthGate: AttachmentGate?
    let failsAmbiguously: Bool
    let responseStatus: String
    let returnsEmptyHistory: Bool
    let durableOutboxAvailable: Bool
    let routeLeasePlan: AttachmentRouteLeasePlan?

    init(
        capture: AttachmentSendCapture? = nil,
        healthGate: AttachmentGate? = nil,
        failsAmbiguously: Bool = false,
        responseStatus: String = "started",
        returnsEmptyHistory: Bool = false,
        durableOutboxAvailable: Bool = true,
        routeLeasePlan: AttachmentRouteLeasePlan? = nil)
    {
        self.capture = capture
        self.healthGate = healthGate
        self.failsAmbiguously = failsAmbiguously
        self.responseStatus = responseStatus
        self.returnsEmptyHistory = returnsEmptyHistory
        self.durableOutboxAvailable = durableOutboxAvailable
        self.routeLeasePlan = routeLeasePlan
    }

    func requestHistory(sessionKey _: String) async throws -> OpenClawChatHistoryPayload {
        if self.returnsEmptyHistory {
            return OpenClawChatHistoryPayload(
                sessionKey: "main",
                sessionId: "session-main",
                messages: [],
                thinkingLevel: "off")
        }
        throw NSError(domain: "ChatViewModelAttachmentTests", code: 1)
    }

    func sendMessage(
        sessionKey _: String,
        message: String,
        thinking _: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        await self.capture?.store(attachments, message: message)
        if self.failsAmbiguously {
            throw NSError(
                domain: "ChatViewModelAttachmentTests",
                code: 9,
                userInfo: [NSLocalizedDescriptionKey: "Connection lost"])
        }
        return OpenClawChatSendResponse(runId: idempotencyKey, status: self.responseStatus)
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        await self.healthGate?.wait()
        return true
    }

    func listSessions(
        limit _: Int?,
        search _: String?,
        archived _: Bool) async throws -> OpenClawChatSessionsListResponse
    {
        OpenClawChatSessionsListResponse(ts: nil, path: nil, count: 0, defaults: nil, sessions: [])
    }

    func acquireOutboxRouteLease() async -> OpenClawChatTransportRouteLeaseResult {
        let availability: AttachmentRouteLeaseAvailability = if let routeLeasePlan {
            await routeLeasePlan.next()
        } else {
            self.durableOutboxAvailable ? .available : .unsupported
        }
        switch availability {
        case .indeterminate:
            return .unavailable(reason: nil)
        case .unsupported:
            return .unavailable(
                reason: OpenClawChatTransportUpgradeMessage.routingContract,
                allowsLiveSend: true)
        case .available:
            break
        }
        let transport = self
        return .available(OpenClawChatTransportRouteLease(
            sendTargetedMessage: { sessionKey, target, message, thinking, idempotencyKey, attachments in
                try await transport.sendMessage(
                    sessionKey: sessionKey,
                    target: target,
                    message: message,
                    thinking: thinking,
                    idempotencyKey: idempotencyKey,
                    attachments: attachments)
            },
            requestHistoryWithReceipts: { sessionKey, _, cursor, ids in
                try await transport.requestHistory(sessionKey: sessionKey, cursor: cursor, inputRunIDs: ids)
            }))
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        AsyncStream { _ in }
    }
}

private func makeAttachmentOutbox() throws -> OpenClawChatSQLiteTranscriptCache {
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("attachment-outbox-\(UUID().uuidString)", isDirectory: true)
    return try OpenClawClientDatabases(directoryURL: directory).store(gatewayID: "attachment-tests")
}

@MainActor
private func makeDurableAttachmentViewModel(
    transport: AttachmentProcessingTransport,
    outbox: OpenClawChatSQLiteTranscriptCache) -> OpenClawChatViewModel
{
    OpenClawChatViewModel(
        sessionKey: "main",
        transport: transport,
        transcriptCache: outbox,
        outbox: outbox)
}

func makeChatAttachmentJPEG(width: Int, height: Int) throws -> Data {
    guard
        let context = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else {
        throw NSError(domain: "ChatViewModelAttachmentTests", code: 3)
    }

    context.setFillColor(CGColor(red: 0.2, green: 0.4, blue: 0.8, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.setFillColor(CGColor(red: 0.9, green: 0.5, blue: 0.1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width / 2, height: height / 2))

    guard let image = context.makeImage() else {
        throw NSError(domain: "ChatViewModelAttachmentTests", code: 4)
    }

    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else {
        throw NSError(domain: "ChatViewModelAttachmentTests", code: 5)
    }
    CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.95] as CFDictionary)
    guard CGImageDestinationFinalize(destination) else {
        throw NSError(domain: "ChatViewModelAttachmentTests", code: 6)
    }
    return data as Data
}

private func chatAttachmentDimensions(for data: Data) -> (width: Int, height: Int)? {
    guard
        let source = CGImageSourceCreateWithData(data as CFData, nil),
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
        let width = properties[kCGImagePropertyPixelWidth] as? NSNumber,
        let height = properties[kCGImagePropertyPixelHeight] as? NSNumber
    else {
        return nil
    }
    return (width.intValue, height.intValue)
}

final class ChatViewModelAttachmentTests: XCTestCase {
    func testImageAttachmentsAreProcessedBeforeStaging() async throws {
        let imageData = try makeChatAttachmentJPEG(width: 3000, height: 4000)
        let viewModel = await MainActor.run {
            OpenClawChatViewModel(sessionKey: "main", transport: AttachmentProcessingTransport())
        }

        await MainActor.run {
            viewModel.addImageAttachment(data: imageData, fileName: "camera.heic", mimeType: "image/jpeg")
        }

        await waitForObservedState { !viewModel.attachments.isEmpty || viewModel.errorText != nil }

        let attachment = try await MainActor.run {
            guard let attachment = viewModel.attachments.first else {
                throw NSError(domain: "ChatViewModelAttachmentTests", code: 7)
            }
            return (attachment.fileName, attachment.mimeType, attachment.data)
        }
        let dimensions = try XCTUnwrap(chatAttachmentDimensions(for: attachment.2))

        XCTAssertEqual(attachment.0, "camera.jpg")
        XCTAssertEqual(attachment.1, "image/jpeg")
        XCTAssertLessThanOrEqual(attachment.2.count, ChatImageProcessor.maxPayloadBytes)
        XCTAssertLessThanOrEqual(max(dimensions.width, dimensions.height), ChatImageProcessor.maxLongEdgePx)
        let errorText = await MainActor.run { viewModel.errorText }
        XCTAssertNil(errorText)
    }

    func testVideoFileStagesWithoutTranscodeAndSendsOriginalPayloadMetadata() async throws {
        let capture = AttachmentSendCapture()
        let data = Data("fixture-video-container".utf8)
        let fileURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("composer-video-\(UUID().uuidString).mp4")
        try data.write(to: fileURL)
        defer { try? FileManager.default.removeItem(at: fileURL) }
        let viewModel = await MainActor.run {
            OpenClawChatViewModel(
                sessionKey: "main",
                transport: AttachmentProcessingTransport(capture: capture))
        }

        await MainActor.run { viewModel.addAttachments(urls: [fileURL]) }
        await waitForObservedState { !viewModel.attachments.isEmpty || viewModel.errorText != nil }

        let staged = try await MainActor.run { () throws -> (Data, String, String) in
            let attachment = try XCTUnwrap(viewModel.attachments.first)
            return (attachment.data, attachment.fileName, attachment.mimeType)
        }
        XCTAssertEqual(staged.0, data)
        XCTAssertEqual(staged.1, fileURL.lastPathComponent)
        XCTAssertEqual(staged.2, "video/mp4")

        await viewModel.send()?.value
        let attachmentCount = await capture.count()
        XCTAssertEqual(attachmentCount, 1)
        let capturedPayload = await capture.first()
        let payload = try XCTUnwrap(capturedPayload)
        XCTAssertEqual(payload.type, "file")
        XCTAssertEqual(payload.fileName, fileURL.lastPathComponent)
        XCTAssertEqual(payload.mimeType, "video/mp4")
        XCTAssertEqual(payload.content, data.base64EncodedString())
    }

    func testVoiceNoteAttachmentStagesAudioAndDeletesTemporaryFile() async throws {
        let fileURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("voice-note-20260706-120000.m4a")
        let data = Data("voice-note-data".utf8)
        try data.write(to: fileURL)
        let viewModel = await MainActor.run {
            OpenClawChatViewModel(sessionKey: "main", transport: AttachmentProcessingTransport())
        }

        await viewModel.addVoiceNoteAttachment(fileURL: fileURL, durationSeconds: 3712.4)

        let attachment = try await MainActor.run { () throws -> (Data, String, String, String, Double?, Bool) in
            let attachment = try XCTUnwrap(viewModel.attachments.first)
            return (
                attachment.data,
                attachment.fileName,
                attachment.mimeType,
                attachment.type,
                attachment.durationSeconds,
                attachment.preview == nil)
        }
        XCTAssertEqual(attachment.0, data)
        XCTAssertEqual(attachment.1, "voice-note-20260706-120000.m4a")
        XCTAssertEqual(attachment.2, "audio/mp4")
        XCTAssertEqual(attachment.3, "file")
        XCTAssertEqual(attachment.4, 3712.4)
        XCTAssertTrue(attachment.5)
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
    }

    @MainActor
    func testOversizeVoiceNoteStaysAvailableForRetry() async throws {
        let fileURL = FileManager.default.temporaryDirectory.appendingPathComponent("voice-note-\(UUID()).m4a")
        try Data([1, 2, 3]).write(to: fileURL)
        defer { try? FileManager.default.removeItem(at: fileURL) }
        var transport = AttachmentProcessingTransport()
        transport.limits = GatewayAttachmentLimits(maxBytes: 2, maxImageBytes: 2)
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        let accepted = await model.sendVoiceNote(.init(fileURL: fileURL, durationSeconds: 240))
        XCTAssertFalse(accepted)
        XCTAssertTrue(model.errorText?.contains("too large") == true)
        let staged = await model.addVoiceNoteAttachment(fileURL: fileURL, durationSeconds: 240)
        XCTAssertFalse(staged)
        XCTAssertEqual(try Data(contentsOf: fileURL), Data([1, 2, 3]))
        let retry = OpenClawChatViewModel(sessionKey: "main", transport: AttachmentProcessingTransport())
        let recovered = await retry.addVoiceNoteAttachment(fileURL: fileURL, durationSeconds: 240)
        XCTAssertTrue(recovered)
        XCTAssertEqual(retry.attachments.first?.data, Data([1, 2, 3]))
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
    }

    func testMalformedVoiceNoteDurationIsNormalized() async throws {
        let fileURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("voice-note-malformed-duration.m4a")
        try Data("voice-note".utf8).write(to: fileURL)
        let viewModel = await MainActor.run {
            OpenClawChatViewModel(sessionKey: "main", transport: AttachmentProcessingTransport())
        }

        await viewModel.addVoiceNoteAttachment(fileURL: fileURL, durationSeconds: .infinity)

        let duration = await MainActor.run { viewModel.attachments.first?.durationSeconds }
        XCTAssertEqual(duration, 0)
    }

    func testPartialIdentitySyncPreservesTheOtherDeferredComponent() async {
        let state = await MainActor.run {
            let oldContract = "per-sender|main|main"
            let newContract = "per-sender|work-main|main"
            let contractViewModel = OpenClawChatViewModel(
                sessionKey: "main",
                transport: AttachmentProcessingTransport(),
                activeAgentId: "main",
                sessionRoutingContract: oldContract)
            let contractAttachment = OpenClawPendingAttachment(
                url: nil,
                data: Data("contract".utf8),
                fileName: "contract.m4a",
                mimeType: "audio/mp4",
                preview: nil)
            contractViewModel.attachments = [contractAttachment]

            contractViewModel.syncSessionRoutingContract(newContract)
            contractViewModel.syncActiveAgentId("main")
            contractViewModel.removeAttachment(contractAttachment.id)

            let agentViewModel = OpenClawChatViewModel(
                sessionKey: "main",
                transport: AttachmentProcessingTransport(),
                activeAgentId: "main",
                sessionRoutingContract: oldContract)
            let agentAttachment = OpenClawPendingAttachment(
                url: nil,
                data: Data("agent".utf8),
                fileName: "agent.m4a",
                mimeType: "audio/mp4",
                preview: nil)
            agentViewModel.attachments = [agentAttachment]

            agentViewModel.syncActiveAgentId("work")
            agentViewModel.syncSessionRoutingContract(oldContract)
            agentViewModel.removeAttachment(agentAttachment.id)

            return (
                contractAgentID: contractViewModel.activeAgentId,
                contract: contractViewModel.sessionRoutingContract,
                agentID: agentViewModel.activeAgentId,
                agentContract: agentViewModel.sessionRoutingContract)
        }

        XCTAssertEqual(state.contractAgentID, "main")
        XCTAssertEqual(state.contract, "per-sender|work-main|main")
        XCTAssertEqual(state.agentID, "work")
        XCTAssertEqual(state.agentContract, "per-sender|main|main")
    }

    func testAttachmentStagingPinsSessionAndIdentityUntilItFinishes() async {
        let state = await MainActor.run {
            let viewModel = OpenClawChatViewModel(
                sessionKey: "main",
                transport: AttachmentProcessingTransport(),
                activeAgentId: "main",
                sessionRoutingContract: "per-sender|main|main")

            viewModel.beginAttachmentStaging()
            viewModel.syncSession(to: "agent:work:main")
            viewModel.syncDeliveryIdentity(
                activeAgentId: "work",
                sessionRoutingContract: "per-sender|main|work")

            let pinned = (
                isPinned: viewModel.isAttachmentOwnerPinned,
                sessionKey: viewModel.sessionKey,
                agentID: viewModel.activeAgentId,
                contract: viewModel.sessionRoutingContract)

            viewModel.endAttachmentStaging()

            let released = (
                isPinned: viewModel.isAttachmentOwnerPinned,
                sessionKey: viewModel.sessionKey,
                agentID: viewModel.activeAgentId,
                contract: viewModel.sessionRoutingContract)
            return (pinned: pinned, released: released)
        }

        XCTAssertTrue(state.pinned.isPinned)
        XCTAssertEqual(state.pinned.sessionKey, "main")
        XCTAssertEqual(state.pinned.agentID, "main")
        XCTAssertEqual(state.pinned.contract, "per-sender|main|main")
        XCTAssertFalse(state.released.isPinned)
        XCTAssertEqual(state.released.sessionKey, "agent:work:main")
        XCTAssertEqual(state.released.agentID, "work")
        XCTAssertEqual(state.released.contract, "per-sender|main|work")
    }

    func testRecordingPinsSessionAndIdentityUntilItEnds() async {
        let state = await MainActor.run {
            let ownerActivity = AttachmentOwnerActivity()
            let viewModel = OpenClawChatViewModel(
                sessionKey: "main",
                transport: AttachmentProcessingTransport(),
                activeAgentId: "main",
                sessionRoutingContract: "per-sender|main|main",
                attachmentOwnerIsActive: { ownerActivity.isActive })

            viewModel.syncSession(to: "agent:work:main")
            viewModel.syncDeliveryIdentity(
                activeAgentId: "work",
                sessionRoutingContract: "per-sender|main|work")

            let pinned = (
                isPinned: viewModel.isAttachmentOwnerPinned,
                sessionKey: viewModel.sessionKey,
                agentID: viewModel.activeAgentId,
                contract: viewModel.sessionRoutingContract)

            ownerActivity.isActive = false
            viewModel.attachmentOwnerActivityChanged()

            let released = (
                isPinned: viewModel.isAttachmentOwnerPinned,
                sessionKey: viewModel.sessionKey,
                agentID: viewModel.activeAgentId,
                contract: viewModel.sessionRoutingContract)
            return (pinned: pinned, released: released)
        }

        XCTAssertTrue(state.pinned.isPinned)
        XCTAssertEqual(state.pinned.sessionKey, "main")
        XCTAssertEqual(state.pinned.agentID, "main")
        XCTAssertEqual(state.pinned.contract, "per-sender|main|main")
        XCTAssertFalse(state.released.isPinned)
        XCTAssertEqual(state.released.sessionKey, "agent:work:main")
        XCTAssertEqual(state.released.agentID, "work")
        XCTAssertEqual(state.released.contract, "per-sender|main|work")
    }

    func testAttachmentSendWithoutOutboxUsesLiveTransport() async throws {
        let capture = AttachmentSendCapture()
        let viewModel = await MainActor.run {
            let viewModel = OpenClawChatViewModel(
                sessionKey: "main",
                transport: AttachmentProcessingTransport(capture: capture))
            viewModel.attachments = [
                OpenClawPendingAttachment(
                    url: nil,
                    data: Data("fixture-voice-note".utf8),
                    fileName: "fixture.m4a",
                    mimeType: "audio/mp4",
                    preview: nil,
                    durationSeconds: 4),
            ]
            return viewModel
        }

        await viewModel.send()?.value
        let attachmentCount = await capture.count()
        XCTAssertEqual(attachmentCount, 1)

        let capturedPayload = await capture.first()
        let payload = try XCTUnwrap(capturedPayload)
        XCTAssertEqual(payload.content, Data("fixture-voice-note".utf8).base64EncodedString())
        // An attachment-only send carries no text the person did not write, as the Control UI sends it.
        let sentMessage = await capture.message
        XCTAssertEqual(sentMessage, "")
        let state = await MainActor.run {
            (
                viewModel.attachments.isEmpty,
                viewModel.errorText,
                viewModel.messages.last?.content.first { $0.mimeType == "audio/mp4" }?.durationSeconds,
                viewModel.messages.last.map(ChatMessageVisibleText.visibleText(in:)))
        }
        XCTAssertTrue(state.0)
        XCTAssertNil(state.1)
        XCTAssertEqual(state.2, 4)
        XCTAssertEqual(state.3, "")
    }

    func testHealthyLegacyGatewayUsesLiveAttachmentPath() async throws {
        let capture = AttachmentSendCapture()
        let outbox = try makeAttachmentOutbox()
        let viewModel = await MainActor.run {
            makeDurableAttachmentViewModel(
                transport: AttachmentProcessingTransport(
                    capture: capture,
                    returnsEmptyHistory: true,
                    durableOutboxAvailable: false),
                outbox: outbox)
        }
        await MainActor.run { viewModel.load() }
        // Wait for outbox restore too: until it completes, sends deliberately
        // route behind the outbox (FIFO gate), which is not the path under test.
        await viewModel.bootstrapTask?.value
        await waitForObservedState { viewModel.hasRestoredOutboxMessages }
        let bootstrapState = await MainActor.run { (viewModel.healthOK, viewModel.isLoading) }
        XCTAssertTrue(bootstrapState.0)
        XCTAssertFalse(bootstrapState.1)
        await MainActor.run {
            viewModel.attachments = [
                OpenClawPendingAttachment(
                    url: nil,
                    data: Data("legacy-voice-note".utf8),
                    fileName: "legacy.m4a",
                    mimeType: "audio/mp4",
                    preview: nil,
                    durationSeconds: 3),
            ]
        }
        await viewModel.send()?.value
        let attachmentCount = await capture.count()
        XCTAssertEqual(attachmentCount, 1)

        let commands = await outbox.loadCommands()
        XCTAssertTrue(commands.isEmpty)
    }

    func testIndeterminateOutboxRouteRetainsAttachmentAndRetriesOnceAvailable() async throws {
        let capture = AttachmentSendCapture()
        let routeLeasePlan = AttachmentRouteLeasePlan([
            .indeterminate,
            .available,
            .available,
        ])
        let outbox = try makeAttachmentOutbox()
        let attachmentData = Data("retry-image".utf8)
        let viewModel = await MainActor.run {
            makeDurableAttachmentViewModel(
                transport: AttachmentProcessingTransport(
                    capture: capture,
                    returnsEmptyHistory: true,
                    routeLeasePlan: routeLeasePlan),
                outbox: outbox)
        }
        await MainActor.run { viewModel.load() }
        await viewModel.bootstrapTask?.value
        await waitForObservedState { viewModel.hasRestoredOutboxMessages }
        let bootstrapState = await MainActor.run { (viewModel.healthOK, viewModel.isLoading) }
        XCTAssertTrue(bootstrapState.0)
        XCTAssertFalse(bootstrapState.1)
        let attachmentID = await MainActor.run {
            let attachment = OpenClawPendingAttachment(
                url: nil,
                data: attachmentData,
                fileName: "retry.jpg",
                mimeType: "image/jpeg",
                preview: nil)
            viewModel.input = "retry caption"
            viewModel.attachments = [attachment]
            return attachment.id
        }

        let routeError =
            "Couldn’t send this attachment. Reconnect, then try again."
        await viewModel.send()?.value
        let errorText = await MainActor.run { viewModel.errorText }
        XCTAssertEqual(errorText, routeError)
        let retainedState = await MainActor.run {
            (viewModel.input, viewModel.attachments.map(\.id))
        }
        XCTAssertEqual(retainedState.0, "retry caption")
        XCTAssertEqual(retainedState.1, [attachmentID])
        let retainedCommands = await outbox.loadCommands()
        let initialSendCount = await capture.sendCount()
        XCTAssertTrue(retainedCommands.isEmpty)
        XCTAssertEqual(initialSendCount, 0)

        await viewModel.send()?.value
        await capture.sent.waitUntilEntered()

        let capturedPayload = await capture.first()
        let payload = try XCTUnwrap(capturedPayload)
        XCTAssertEqual(payload.fileName, "retry.jpg")
        XCTAssertEqual(payload.mimeType, "image/jpeg")
        XCTAssertEqual(payload.content, attachmentData.base64EncodedString())
        let finalSendCount = await capture.sendCount()
        XCTAssertEqual(finalSendCount, 1)
        let sentState = await MainActor.run {
            (viewModel.input, viewModel.attachments.isEmpty, viewModel.errorText)
        }
        XCTAssertEqual(sentState.0, "")
        XCTAssertTrue(sentState.1)
        XCTAssertNil(sentState.2)
    }

    func testLegacyGatewayRetainsAttachmentUntilOutboxRestoreCompletes() async throws {
        let capture = AttachmentSendCapture()
        let outbox = try makeAttachmentOutbox()
        let viewModel = await MainActor.run {
            let viewModel = makeDurableAttachmentViewModel(
                transport: AttachmentProcessingTransport(
                    capture: capture,
                    durableOutboxAvailable: false),
                outbox: outbox)
            viewModel.attachments = [
                OpenClawPendingAttachment(
                    url: nil,
                    data: Data("restore-race".utf8),
                    fileName: "restore-race.m4a",
                    mimeType: "audio/mp4",
                    preview: nil,
                    durationSeconds: 2),
            ]
            return viewModel
        }

        await viewModel.send()?.value
        let errorText = await MainActor.run { viewModel.errorText }
        XCTAssertTrue(errorText?.contains("Restoring queued messages") == true)

        let state = await MainActor.run { (viewModel.attachments.count, viewModel.input) }
        let sendCount = await capture.count()
        let commands = await outbox.loadCommands()
        XCTAssertEqual(state.0, 1)
        XCTAssertEqual(state.1, "")
        XCTAssertEqual(sendCount, 0)
        XCTAssertTrue(commands.isEmpty)
    }

    func testFailedAttachmentSendWithoutOutboxRestoresDraft() async {
        let capture = AttachmentSendCapture()
        let attachmentData = Data("retry-voice-note".utf8)
        let viewModel = await MainActor.run {
            OpenClawChatViewModel(
                sessionKey: "main",
                transport: AttachmentProcessingTransport(
                    capture: capture,
                    failsAmbiguously: true))
        }
        let attachmentID = await MainActor.run {
            let attachment = OpenClawPendingAttachment(
                url: nil,
                data: attachmentData,
                fileName: "retry.m4a",
                mimeType: "audio/mp4",
                preview: nil,
                durationSeconds: 5)
            viewModel.input = "retry caption"
            viewModel.attachments = [attachment]
            return attachment.id
        }

        await viewModel.send()?.value
        let errorText = await MainActor.run { viewModel.errorText }
        XCTAssertEqual(errorText, "Couldn’t send your message.")

        let state = await MainActor.run {
            (
                viewModel.input,
                viewModel.attachments.map(\.id),
                viewModel.attachments.first?.data,
                viewModel.messages.contains { $0.idempotencyKey?.hasSuffix(":user") == true })
        }
        XCTAssertEqual(state.0, "retry caption")
        XCTAssertEqual(state.1, [attachmentID])
        XCTAssertEqual(state.2, attachmentData)
        XCTAssertFalse(state.3)
    }

    func testVoiceNoteSendUsesExistingAttachmentPayloadAndOptimisticDuration() async throws {
        let capture = AttachmentSendCapture()
        let transport = AttachmentProcessingTransport(capture: capture)
        let fileURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("voice-note-20260706-120001.m4a")
        let data = Data(repeating: 0x41, count: 7_500_000)
        try data.write(to: fileURL)
        let outbox = try makeAttachmentOutbox()
        let viewModel = await MainActor.run {
            makeDurableAttachmentViewModel(transport: transport, outbox: outbox)
        }

        defer { try? FileManager.default.removeItem(at: fileURL) }
        let pick = ChatMentionPick(profileID: "sam", name: "Sam", start: 10)
        let other = await MainActor.run {
            let attachment = OpenClawPendingAttachment(
                url: nil, data: Data([1]), fileName: "other.pdf", mimeType: "application/pdf", preview: nil)
            viewModel.input = "Keep this @Sam"
            viewModel.sessionPresence.mentionPicks = [pick]
            viewModel.attachments = [attachment]
            return attachment.id
        }
        let accepted = await viewModel.sendVoiceNote(.init(fileURL: fileURL, durationSeconds: 1860))
        guard accepted else { return XCTFail("Expected the long voice note to be queued") }
        let draft = await MainActor.run {
            (viewModel.input, viewModel.attachments.map(\.id), viewModel.composerMentionPicks)
        }
        XCTAssertEqual(draft.0, "Keep this @Sam")
        XCTAssertEqual(draft.1, [other])
        XCTAssertEqual(draft.2, [pick])
        await capture.sent.waitUntilEntered()
        let attachmentCount = await capture.count()
        XCTAssertEqual(attachmentCount, 1)

        let capturedPayload = await capture.first()
        let payload = try XCTUnwrap(capturedPayload)
        XCTAssertEqual(payload.type, "file")
        XCTAssertEqual(payload.mimeType, "audio/mp4")
        XCTAssertEqual(payload.fileName, "voice-note-20260706-120001.m4a")
        XCTAssertEqual(payload.content, data.base64EncodedString())
        let sentMessage = await capture.message
        XCTAssertEqual(sentMessage, "")

        let optimisticAudio = await MainActor.run {
            viewModel.messages.last?.content.first { $0.mimeType == "audio/mp4" }
        }
        XCTAssertEqual(optimisticAudio?.type, "file")
        XCTAssertEqual(optimisticAudio?.mimeType, "audio/mp4")
        XCTAssertEqual(optimisticAudio?.durationSeconds, 1860)
    }

    func testVoiceNoteSendKeepsCapturedDurationWhenDraftChangesDuringHealthCheck() async {
        let capture = AttachmentSendCapture()
        let healthGate = AttachmentGate()
        let transport = AttachmentProcessingTransport(capture: capture, healthGate: healthGate)
        let (viewModel, draftAttachmentID) = await MainActor.run {
            let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
            let draftAttachment = OpenClawPendingAttachment(
                url: nil,
                data: Data("draft-audio".utf8),
                fileName: "draft.m4a",
                mimeType: "audio/mp4",
                preview: nil,
                durationSeconds: 21.2)
            viewModel.attachments = [draftAttachment]
            return (viewModel, draftAttachment.id)
        }

        let send = await viewModel.send()
        await healthGate.waitUntilEntered()
        await MainActor.run {
            viewModel.removeAttachment(draftAttachmentID)
            viewModel.attachments.append(
                OpenClawPendingAttachment(
                    url: nil,
                    data: Data("replacement-audio".utf8),
                    fileName: "replacement.m4a",
                    mimeType: "audio/mp4",
                    preview: nil,
                    durationSeconds: 99))
        }
        await healthGate.release()
        await send?.value
        let attachmentCount = await capture.count()
        XCTAssertEqual(attachmentCount, 1)

        let optimisticAudio = await MainActor.run {
            viewModel.messages.last?.content.first { $0.mimeType == "audio/mp4" }
        }
        XCTAssertEqual(optimisticAudio?.fileName, "draft.m4a")
        XCTAssertEqual(optimisticAudio?.durationSeconds, 21.2)
    }

    @MainActor
    func testAmbiguousVoiceNoteSurvivesViewModelRecreation() async throws {
        let outbox = try makeAttachmentOutbox()
        var firstViewModel: OpenClawChatViewModel? = await MainActor.run {
            let viewModel = makeDurableAttachmentViewModel(
                transport: AttachmentProcessingTransport(failsAmbiguously: true),
                outbox: outbox)
            viewModel.attachments = [
                OpenClawPendingAttachment(
                    url: nil,
                    data: Data("durable-voice-note".utf8),
                    fileName: "durable.m4a",
                    mimeType: "audio/mp4",
                    preview: nil,
                    durationSeconds: 42),
            ]
            return viewModel
        }

        await firstViewModel?.send()?.value
        await waitForObservedState {
            firstViewModel?.outboxStatesByMessageID.values.contains { $0.isFailed } == true
        }
        let persistedCommands = await outbox.loadCommands()
        let persisted = try XCTUnwrap(persistedCommands.first)
        XCTAssertEqual(persisted.status, .failed)
        XCTAssertEqual(persisted.lastError, OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError)
        XCTAssertEqual(persisted.attachments.first?.data, Data("durable-voice-note".utf8))
        XCTAssertEqual(persisted.attachments.first?.durationSeconds, 42)

        await MainActor.run { firstViewModel = nil }
        let restoredViewModel = await MainActor.run {
            makeDurableAttachmentViewModel(
                transport: AttachmentProcessingTransport(returnsEmptyHistory: true),
                outbox: outbox)
        }
        await MainActor.run { restoredViewModel.load() }
        await restoredViewModel.bootstrapTask?.value
        await waitForObservedState { restoredViewModel.hasRestoredOutboxMessages }

        let restored = try await MainActor.run { () throws -> (String?, Double?, Bool) in
            let message = try XCTUnwrap(restoredViewModel.messages.first)
            let audio = try XCTUnwrap(message.content.first { $0.mimeType == "audio/mp4" })
            return (
                audio.content?.value as? String,
                audio.durationSeconds,
                restoredViewModel.outboxState(for: message.id)?.isFailed == true)
        }
        XCTAssertEqual(restored.0, Data("durable-voice-note".utf8).base64EncodedString())
        XCTAssertEqual(restored.1, 42)
        XCTAssertTrue(restored.2)
    }

    func testCanonicalVoiceNoteConfirmationPreservesDurationAndDeletesDurableBytes() async throws {
        let outbox = try makeAttachmentOutbox()
        let viewModel = await MainActor.run {
            let viewModel = makeDurableAttachmentViewModel(
                transport: AttachmentProcessingTransport(),
                outbox: outbox)
            viewModel.attachments = [
                OpenClawPendingAttachment(
                    url: nil,
                    data: Data("confirmed-voice-note".utf8),
                    fileName: "confirmed.m4a",
                    mimeType: "audio/mp4",
                    preview: nil,
                    durationSeconds: 7),
            ]
            return viewModel
        }

        await viewModel.send()?.value
        await waitForObservedState { viewModel.outboxStatesByMessageID.values.contains(.confirming) }
        let awaitingCommands = await outbox.loadCommands()
        let command = try XCTUnwrap(awaitingCommands.first)
        XCTAssertEqual(command.status, .awaitingConfirmation)
        let canonical = try JSONDecoder().decode(
            OpenClawChatMessage.self,
            from: Data(
                """
                {"role":"user","content":"See attached.","__openclaw":{"idempotencyKey":"\(command
                    .id):user"},"MediaPaths":["media/inbound/media-1.m4a"],"MediaTypes":["audio/mp4"]}
                """.utf8))
        await viewModel.confirmOutboxCommandsNow(in: [canonical])

        let remainingCommands = await outbox.loadCommands()
        XCTAssertTrue(remainingCommands.isEmpty)
        let cached = await outbox.loadTranscript(sessionKey: "main", agentID: nil)
        let cachedMessage = try XCTUnwrap(cached.first)
        let cachedAudio = try XCTUnwrap(cachedMessage.content.first { $0.mimeType == "audio/mp4" })
        XCTAssertEqual(cachedAudio.fileName, "media-1.m4a")
        XCTAssertNil(cachedAudio.content)
        XCTAssertEqual(cachedAudio.durationSeconds, 7)
    }

    @MainActor
    func testCanonicalVoiceNotePreservesOptimisticDuration() throws {
        let localAudio = OpenClawChatMessageContent(
            type: "file",
            text: nil,
            mimeType: "audio/mp4",
            fileName: "voice-note-local.m4a",
            durationSeconds: 14.6,
            content: AnyCodable("local"))
        let existing = OpenClawChatMessage(
            role: "user",
            content: [localAudio],
            timestamp: nil,
            idempotencyKey: "run:user")
        let incoming = try JSONDecoder().decode(
            OpenClawChatMessage.self,
            from: Data(
                #"""
                {"role":"user","content":[
                    {"type":"text","text":"See attached."},
                    {"type":"file","mimeType":"audio/mp4","fileName":"media-1.m4a",
                     "runId":"voice-run","preview":{"title":"Voice transcript"}}
                ],"__openclaw":{"idempotencyKey":"run:user"}}
                """#.utf8))

        let adopted = OpenClawChatViewModel.adoptingCanonicalMessage(incoming, over: existing)

        let audio = try XCTUnwrap(adopted.content.first { $0.mimeType == "audio/mp4" })
        XCTAssertEqual(audio.fileName, "media-1.m4a")
        XCTAssertNil(audio.content)
        XCTAssertEqual(audio.durationSeconds, 14.6)
        XCTAssertEqual(audio.runId, "voice-run")
        XCTAssertEqual(audio.preview?.title, "Voice transcript")
    }

    @MainActor
    func testBatchURLAttachmentsPreserveOrderAndCumulativeBudget() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let jpeg = try makeChatAttachmentJPEG(width: 1200, height: 900)
        let processed = try ChatImageProcessor.processForUpload(data: jpeg)
        let urls = try (0..<6).map { index -> URL in
            let url = dir.appendingPathComponent("batch-\(index).jpg")
            try jpeg.write(to: url)
            return url
        }

        var transport = AttachmentProcessingTransport()
        transport.limits = GatewayAttachmentLimits(
            maxBytes: processed.count * 4 + processed.count / 2,
            maxImageBytes: processed.count * 2)
        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { viewModel.detachTransport() }

        await viewModel.loadAttachments(urls: urls)

        XCTAssertEqual(
            viewModel.attachments.map(\.fileName),
            ["batch-0.jpg", "batch-1.jpg", "batch-2.jpg", "batch-3.jpg"])
        XCTAssertTrue(viewModel.attachments.allSatisfy { $0.preview != nil && $0.data == processed })
        XCTAssertTrue(viewModel.errorText?.contains("batch-4.jpg") == true)
    }

    @MainActor
    func testBatchURLAttachmentsPreserveOrderUnderTightSourceByteBudgetAndSkipRemovedLead() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let jpeg = try makeChatAttachmentJPEG(width: 800, height: 600)
        let img0 = dir.appendingPathComponent("removed-0.jpg")
        let doc1 = dir.appendingPathComponent("note-1.txt")
        let img2 = dir.appendingPathComponent("keep-2.jpg")
        let img3 = dir.appendingPathComponent("keep-3.jpg")
        try jpeg.write(to: img0)
        try Data("hello".utf8).write(to: doc1)
        try jpeg.write(to: img2)
        try jpeg.write(to: img3)

        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: AttachmentProcessingTransport())
        defer { viewModel.detachTransport() }
        let preps: [UUID?] = [UUID(), nil, nil, nil]
        await viewModel.loadAttachments(
            urls: [img0, doc1, img2, img3],
            preparations: preps,
            sourceByteBudgetLimit: jpeg.count)
        XCTAssertEqual(viewModel.attachments.map(\.fileName), ["note-1.txt", "keep-2.jpg", "keep-3.jpg"])

        let budget = OpenClawChatViewModel.AttachmentSourceByteBudget(limit: 100)
        let firstAcquired = await budget.acquire(70)
        XCTAssertTrue(firstAcquired)
        let secondTask = Task { await budget.acquire(60) }
        try await Task.sleep(for: .milliseconds(20))
        await budget.release(70)
        let secondAcquired = await secondTask.value
        XCTAssertTrue(secondAcquired)
        await budget.release(60)
    }

    @MainActor
    func testOrderedConcurrentBatchReleasesRemovedWorkerAndBoundsWindow() async throws {
        final class UncancellableGate: @unchecked Sendable {
            private let lock = NSLock()
            private var continuation: CheckedContinuation<Void, Never>?
            private var released = false
            private(set) var workerExited = false

            func wait() async {
                await withCheckedContinuation { continuation in
                    let shouldResume = self.lock.withLock { () -> Bool in
                        if self.released { return true }
                        self.continuation = continuation
                        return false
                    }
                    if shouldResume { continuation.resume() }
                }
            }

            func markExited() {
                self.lock.withLock { self.workerExited = true }
            }

            func release() {
                let continuation = self.lock.withLock { () -> CheckedContinuation<Void, Never>? in
                    self.released = true
                    defer { self.continuation = nil }
                    return self.continuation
                }
                continuation?.resume()
            }
        }

        let viewModel = OpenClawChatViewModel(sessionKey: "main", transport: AttachmentProcessingTransport())
        defer { viewModel.detachTransport() }

        var retiredLaunches = 0
        await viewModel.runOrderedConcurrentBatch(
            count: 3,
            maxWindow: 2,
            shouldContinue: { false },
            step: { _ -> OpenClawChatViewModel.OrderedAttachmentStep<Int> in
                retiredLaunches += 1
                return .run { 0 }
            },
            commit: { _, _ in })
        XCTAssertEqual(retiredLaunches, 0)

        let removedPrepID = UUID()
        let stalledGate = UncancellableGate()
        let (stalledStartedStream, stalledStartedGate) = AsyncStream<Void>.makeStream()
        var removedBatchCommitted: [String] = []
        let removedTask = Task { @MainActor in
            await viewModel.runOrderedConcurrentBatch(
                count: 2,
                maxWindow: 2,
                preparations: [nil, removedPrepID],
                shouldContinue: { true },
                step: { index -> OpenClawChatViewModel.OrderedAttachmentStep<Int> in
                    if index == 0 { return .deferSequential }
                    return .run {
                        stalledStartedGate.yield()
                        stalledStartedGate.finish()
                        await stalledGate.wait()
                        stalledGate.markExited()
                        return 1
                    }
                },
                commit: { index, outcome in
                    switch outcome {
                    case .deferred:
                        for await _ in stalledStartedStream {
                            break
                        }
                        viewModel.removeAttachment(removedPrepID)
                        removedBatchCommitted.append("defer-\(index)")
                    case .skipped:
                        removedBatchCommitted.append("skip-\(index)")
                    case let .value(val):
                        removedBatchCommitted.append("val-\(val)")
                    }
                })
        }
        await removedTask.value
        XCTAssertFalse(stalledGate.workerExited)
        stalledGate.release()
        XCTAssertEqual(removedBatchCommitted, ["defer-0", "skip-1"])

        var launched: [Int] = []
        var committed: [String] = []
        let (releaseStream, releaseGate) = AsyncStream<Void>.makeStream()
        let (headStartedStream, headStartedGate) = AsyncStream<Void>.makeStream()
        let (secondDoneStream, secondDoneGate) = AsyncStream<Void>.makeStream()
        let task = Task { @MainActor in
            await viewModel.runOrderedConcurrentBatch(
                count: 6,
                maxWindow: 3,
                shouldContinue: { true },
                step: { index -> OpenClawChatViewModel.OrderedAttachmentStep<Int> in
                    if index == 2 { return .deferSequential }
                    if index == 3 { return .skip }
                    launched.append(index)
                    return .run {
                        if index == 0 {
                            headStartedGate.yield()
                            headStartedGate.finish()
                            for await _ in releaseStream {
                                break
                            }
                        }
                        if index == 1 {
                            secondDoneGate.yield()
                            secondDoneGate.finish()
                        }
                        return index
                    }
                },
                commit: { index, outcome in
                    switch outcome {
                    case .skipped: committed.append("skip-\(index)")
                    case .deferred: committed.append("defer-\(index)")
                    case let .value(val): committed.append("val-\(val)")
                    }
                })
        }
        for await _ in headStartedStream {
            break
        }
        for await _ in secondDoneStream {
            break
        }
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(launched, [0, 1])
        XCTAssertEqual(committed, [])
        releaseGate.yield()
        releaseGate.finish()
        await task.value
        XCTAssertEqual(launched, [0, 1, 4, 5])
        XCTAssertEqual(committed, ["val-0", "val-1", "defer-2", "skip-3", "val-4", "val-5"])
    }
}
