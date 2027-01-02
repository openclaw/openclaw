import AVFoundation
import CoreGraphics
import Foundation
import OpenClawKit
import UniformTypeIdentifiers

enum ChatAttachmentReadError: Error {
    case tooLarge
    case unreadable
}

extension OpenClawChatViewModel {
    static let maxAttachmentBytes = 5_000_000
    /// Bound memory for resize input independently of the encoded upload budget.
    nonisolated static let maxImageSourceBytes = 64 * 1024 * 1024
    nonisolated static let maxConcurrentAttachmentPreparations = 4

    public func addAttachments(urls: [URL]) {
        self.addAttachments(urls: urls, for: nil)
    }

    func addAttachments(urls: [URL], for session: SessionSnapshot?) {
        guard self.ownsAttachmentSession(session) else { return }
        let preparations = urls.map { url in
            let id = self.beginAttachmentPreparation(
                fileName: url.lastPathComponent,
                mimeType: Self.mimeType(for: url) ?? "application/octet-stream")
            self.setAttachmentPreparationReload(id) { model in
                await model.loadAttachments(urls: [url], expectedSession: session, preparations: [id])
            }
            return id
        }
        self.runAttachmentPreparation(preparations) {
            await self.loadAttachments(urls: urls, expectedSession: session, preparations: preparations)
        }
    }

    public func addImageAttachment(data: Data, fileName: String, mimeType: String) {
        let preparation = self.beginAttachmentPreparation(fileName: fileName, mimeType: mimeType)
        self.runAttachmentPreparation([preparation]) {
            let advertisedLimits = await self.transport.attachmentLimits()
            await self.stageImageAttachment(
                url: nil,
                data: data,
                fileName: fileName,
                mimeType: mimeType,
                advertisedLimits: advertisedLimits,
                preparation: preparation)
        }
    }

    func addImageAttachment(
        data: Data,
        fileName: String,
        mimeType: String,
        for session: SessionSnapshot,
        preparation: UUID? = nil) async
    {
        guard self.isCurrentSession(session) else { return }
        self.beginAttachmentStaging()
        defer { self.endAttachmentStaging() }
        let advertisedLimits = await self.transport.attachmentLimits()
        await self.stageImageAttachment(
            url: nil,
            data: data,
            fileName: fileName,
            mimeType: mimeType,
            advertisedLimits: advertisedLimits,
            expectedSession: session,
            preparation: preparation)
    }

    enum PreparedImageOutcome: Sendable {
        case ready(data: Data, previewPixels: CGImage?, fileName: String, url: URL?)
        case empty(fileName: String)
        case tooLarge(fileName: String)
        case unsupported(fileName: String)
        case processFailed(fileName: String, error: Error)
    }

    nonisolated static func prepareImagePayload(
        data: Data,
        fileName: String,
        contentType: UTType,
        url: URL? = nil) -> PreparedImageOutcome
    {
        guard !data.isEmpty else { return .empty(fileName: fileName) }
        if data.count > self.maxImageSourceBytes { return .tooLarge(fileName: fileName) }
        guard contentType.conforms(to: .image) else { return .unsupported(fileName: fileName) }
        do {
            let result = try ChatImageProcessor.processForUploadWithImage(data: data)
            let previewPixels = ChatMediaImageDecoder.composerPreviewPixels(from: result.image)
            return .ready(data: result.data, previewPixels: previewPixels, fileName: fileName, url: url)
        } catch {
            return .processFailed(fileName: fileName, error: error)
        }
    }

    @discardableResult
    func commitPreparedImage(
        _ outcome: PreparedImageOutcome,
        limits: GatewayAttachmentLimits,
        expectedSession: SessionSnapshot? = nil,
        preparation: UUID? = nil) -> ChatAttachmentReadError?
    {
        guard self.ownsAttachmentSession(expectedSession),
              !self.isAttachmentPreparationRemoved(preparation)
        else { return nil }
        switch outcome {
        case let .ready(data, previewPixels, fileName, url):
            do {
                let attachment = try self.preparedImageAttachment(
                    data,
                    preview: previewPixels.map(ChatMediaImageDecoder.platformImage),
                    fileName: fileName,
                    url: url,
                    type: "file",
                    limits: limits,
                    preparation: preparation)
                return self.stageAttachment(attachment, limits: limits, preparation: preparation) ? nil : .tooLarge
            } catch {
                return error
            }
        case let .empty(fileName):
            self.reportAttachmentFailure(
                Self.couldNotAttachMessage(fileName, preparation: preparation),
                preparation: preparation,
                transient: true)
            return .unreadable
        case let .tooLarge(fileName):
            self.reportAttachmentFailure(
                Self.tooLargeMessage(fileName, preparation: preparation),
                preparation: preparation)
            return .tooLarge
        case let .unsupported(fileName):
            self.reportAttachmentFailure(
                preparation == nil
                    ? String(localized: "Only image attachments are supported right now")
                    : Self.unsupportedImageMessage(fileName),
                preparation: preparation)
            return .unreadable
        case let .processFailed(fileName, error):
            self.reportAttachmentFailure(
                preparation == nil
                    ? String(
                        format: String(localized: "Could not process %1$@: %2$@"),
                        fileName,
                        error.localizedDescription)
                    : Self.imageProcessingMessage(error, fileName: fileName),
                preparation: preparation)
            return .unreadable
        }
    }

    enum OrderedAttachmentStep<Value: Sendable> {
        case skip
        case deferSequential
        case run(@Sendable () async -> Value)
    }

    enum OrderedAttachmentOutcome<Value: Sendable> {
        case value(Value)
        case deferred
        case skipped
    }

    func runOrderedConcurrentBatch<Value: Sendable>(
        count: Int,
        maxWindow: Int = maxConcurrentAttachmentPreparations,
        preparations: [UUID?] = [],
        shouldContinue: @MainActor () -> Bool,
        step: @MainActor (Int) -> OrderedAttachmentStep<Value>,
        commit: @MainActor (Int, OrderedAttachmentOutcome<Value>) async -> Void) async
    {
        guard count > 0, maxWindow > 0 else { return }
        let (stream, continuation) = AsyncStream<(Int, OrderedAttachmentOutcome<Value>)>.makeStream()
        var tasks: [Int: Task<Void, Never>] = [:]
        var registeredIDs: [UUID] = []
        var nextToLaunch = 0
        var nextToCommit = 0
        var ready: [Int: OrderedAttachmentOutcome<Value>] = [:]

        defer {
            continuation.finish()
            for task in tasks.values {
                task.cancel()
            }
            for id in registeredIDs {
                self.attachmentPreparationCancelHandlers.removeValue(forKey: id)
            }
        }

        @MainActor func launchTask(at index: Int, work: @escaping @Sendable () async -> Value) {
            let prepID = index < preparations.count ? preparations[index] : nil
            let task = Task(priority: .userInitiated) {
                let value = await work()
                continuation.yield((index, .value(value)))
            }
            tasks[index] = task
            if let prepID {
                registeredIDs.append(prepID)
                self.attachmentPreparationCancelHandlers[prepID] = {
                    task.cancel()
                    continuation.yield((index, .skipped))
                }
            }
        }

        @MainActor func fillWindow() {
            while nextToLaunch < count, nextToLaunch - nextToCommit < maxWindow {
                guard shouldContinue() else { return }
                let index = nextToLaunch
                nextToLaunch += 1
                switch step(index) {
                case .skip:
                    ready[index] = .skipped
                case .deferSequential:
                    ready[index] = .deferred
                case let .run(work):
                    launchTask(at: index, work: work)
                }
            }
        }

        @MainActor func drainReady() async -> Bool {
            while nextToCommit < count, let outcome = ready.removeValue(forKey: nextToCommit) {
                let index = nextToCommit
                nextToCommit += 1
                tasks.removeValue(forKey: index)
                if index < preparations.count, let prepID = preparations[index] {
                    self.attachmentPreparationCancelHandlers.removeValue(forKey: prepID)
                }
                guard shouldContinue() else { return false }
                await commit(index, outcome)
                guard shouldContinue() else { return false }
            }
            return shouldContinue()
        }

        @MainActor func refillAndDrain() async -> Bool {
            while true {
                guard shouldContinue() else { return false }
                let committedBefore = nextToCommit
                fillWindow()
                guard await drainReady() else { return false }
                if nextToCommit >= count || nextToCommit == committedBefore || nextToLaunch >= count {
                    return shouldContinue()
                }
            }
        }

        await withTaskCancellationHandler {
            guard await refillAndDrain() else { return }
            if nextToCommit >= count { return }
            for await (index, outcome) in stream {
                guard index >= nextToCommit else { continue }
                if ready[index] == nil {
                    ready[index] = outcome
                }
                guard await refillAndDrain() else { return }
                if nextToCommit >= count { return }
            }
        } onCancel: {
            continuation.finish()
        }
    }

    /// On iPhone a picked item gets its tile at once, at its final size, with a spinner until it is staged.
    /// Elsewhere the composer has no tile to show, so preparation keeps reporting through `errorText`.
    func beginAttachmentPreparation(
        fileName: String,
        mimeType: String,
        preview: OpenClawPlatformImage? = nil,
        durationSeconds: Double? = nil) -> UUID?
    {
        #if os(iOS)
        let id = UUID()
        self.preparingAttachments.append(OpenClawPreparingAttachment(
            id: id,
            fileName: fileName,
            mimeType: mimeType,
            preview: preview,
            durationSeconds: durationSeconds))
        return id
        #else
        return nil
        #endif
    }

    /// What the tile's retry runs: the same read again, under the same id and staging pin.
    func setAttachmentPreparationReload(
        _ id: UUID?,
        _ work: @escaping @MainActor (OpenClawChatViewModel) async -> Void)
    {
        guard let id, let index = self.preparingAttachments.firstIndex(where: { $0.id == id }) else { return }
        self.preparingAttachments[index].reload = { [weak self] in
            guard let self, let index = self.preparingAttachments.firstIndex(where: { $0.id == id }) else { return }
            self.preparingAttachments[index].failure = nil
            self.preparingAttachments[index].failureIsTransient = false
            self.runAttachmentPreparation([id]) { await work(self) }
        }
    }

    /// Runs under the staging pin. A tile its work neither staged nor failed (its chat went away mid-read)
    /// is removed when the work ends.
    @discardableResult
    func runAttachmentPreparation(
        _ preparations: [UUID?],
        _ work: @escaping @MainActor () async -> Void) -> Task<Void, Never>
    {
        self.beginAttachmentStaging()
        return Task {
            defer {
                self.preparingAttachments.removeAll { $0.failure == nil && preparations.contains($0.id) }
                self.endAttachmentStaging()
            }
            await work()
        }
    }

    /// The iPhone tile says what failed as a sentence that starts with the attachment's name; without a tile the
    /// chat error keeps its wording.
    static func couldNotAttachMessage(_ fileName: String, preparation: UUID?) -> String {
        preparation == nil
            ? String(format: String(localized: "Couldn’t attach %@."), fileName)
            : self.couldNotAttachSentence(fileName)
    }

    static func couldNotAttachSentence(_ name: String) -> String {
        String(format: String(localized: "Couldn’t attach %@."), name)
    }

    /// A video the regular upload could take, picked before the chat exists to receive it.
    static func firstMessageTooLargeMessage(_ fileName: String) -> String {
        let format = String(localized: "%@ is too large for the first message. Remove it, send, then add it again.")
        return String(format: format, fileName)
    }

    static func tooLargeMessage(_ fileName: String, preparation: UUID?) -> String {
        preparation == nil
            ? String(format: String(localized: "Too large to send: %@"), fileName)
            : String(format: String(localized: "%@ is too large to send."), fileName)
    }

    /// What a person calls an attachment: a recorded voice note is "Voice note", never its temporary file name.
    static func displayName(_ attachment: OpenClawPendingAttachment) -> String {
        attachment.mimeType.hasPrefix("audio/") && attachment.durationSeconds != nil
            ? String(localized: "Voice note")
            : attachment.fileName
    }

    private static func unsupportedImageMessage(_ fileName: String) -> String {
        String(format: String(localized: "%@ isn’t a supported image."), fileName)
    }

    /// The tile names the failure by its case instead of printing the processor's own text. `encodeFailed` covers
    /// both "could not fit the upload limit" and a failed JPEG encode, so it says only that the file did not attach.
    static func imageProcessingMessage(_ error: Error, fileName: String) -> String {
        switch error as? ChatImageProcessor.ProcessError {
        case .notAnImage, .decodeFailed: self.unsupportedImageMessage(fileName)
        case .encodeFailed, nil: self.couldNotAttachSentence(fileName)
        }
    }

    func isAttachmentPreparationRemoved(_ id: UUID?) -> Bool {
        guard let id else { return false }
        return !self.preparingAttachments.contains { $0.id == id }
    }

    /// A failure shows on its tile when there is one, and the first one in a run is the one kept.
    /// A removed tile was cancelled, so its failure is dropped. Without a tile it is the chat's error.
    func reportAttachmentFailure(_ message: String, preparation id: UUID?, transient: Bool = false) {
        guard let id else {
            self.errorText = message
            return
        }
        guard let index = self.preparingAttachments.firstIndex(where: { $0.id == id }),
              self.preparingAttachments[index].failure == nil
        else { return }
        self.preparingAttachments[index].failure = message
        self.preparingAttachments[index].failureIsTransient = transient
    }

    func validateAttachmentBudgetForSend(
        _ draftAttachments: [OpenClawPendingAttachment],
        session: SessionSnapshot) async -> Bool
    {
        guard !draftAttachments.isEmpty else { return self.isCurrentSession(session) }
        let limits = await self.transport.attachmentLimits() ?? .legacyClientFallback
        guard self.isCurrentSession(session) else { return false }
        return self.validateAttachmentBudget(draftAttachments, limits: limits)
    }

    private func validateAttachmentBudget(
        _ candidates: [OpenClawPendingAttachment],
        limits: GatewayAttachmentLimits,
        preparation: UUID? = nil) -> Bool
    {
        // Original video bytes travel separately. Non-video selections must still fit the chat frame. A chat that
        // doesn't exist yet sends everything inside the request that creates it.
        let uploadLimit = self.isAwaitingSessionOpen ? nil : limits.maxVideoUploadBytes
        var remainingInline = limits.maxBytes
        var remaining = uploadLimit ?? limits.maxBytes
        for attachment in candidates {
            let separate = uploadLimit != nil && attachment.mimeType.hasPrefix("video/")
            let available = separate ? remaining : min(remaining, remainingInline)
            let individualLimit = separate ? (uploadLimit ?? limits.maxBytes) : limits.maxBytes
            guard attachment.data.count <= available else {
                // The chat error keeps the file name; a tile says what a person calls it.
                let name = preparation == nil ? attachment.fileName : Self.displayName(attachment)
                let uploadsLater = self.isAwaitingSessionOpen && attachment.mimeType.hasPrefix("video/") &&
                    limits.maxVideoUploadBytes.map { attachment.data.count <= $0 } == true
                // On a tile, say whether the file is too large on its own or only with what is already attached.
                let message = if uploadsLater {
                    Self.firstMessageTooLargeMessage(name)
                } else if preparation != nil, attachment.data.count <= individualLimit {
                    String(format: String(localized: "%@ is too large to send with the other attachments."), name)
                } else {
                    Self.tooLargeMessage(name, preparation: preparation)
                }
                self.reportAttachmentFailure(message, preparation: preparation)
                return false
            }
            if !separate { remainingInline -= attachment.data.count }
            remaining -= attachment.data.count
        }
        return true
    }

    /// A prepared attachment carries its tile's id, so it takes the tile's place without moving.
    @discardableResult
    private func stageAttachment(
        _ attachment: OpenClawPendingAttachment,
        limits: GatewayAttachmentLimits,
        preparation: UUID? = nil) -> Bool
    {
        // Removed while it was being read: the user cancelled it.
        guard !self.isAttachmentPreparationRemoved(preparation) else { return true }
        guard self.validateAttachmentBudget(
            self.attachments + [attachment],
            limits: limits,
            preparation: preparation)
        else { return false }
        self.preparingAttachments.removeAll { $0.id == attachment.id }
        self.attachments.append(attachment)
        return true
    }

    /// Removing a tile that is still preparing cancels it; its read finishes and is dropped.
    public func removeAttachment(_ id: OpenClawPendingAttachment.ID) {
        preparingAttachments.removeAll { $0.id == id }
        attachments.removeAll { $0.id == id }
        self.attachmentPreparationCancelHandlers.removeValue(forKey: id)?()
        applyDeferredExternalStateIfReady()
    }

    func restoreEditorAttachments(
        _ editorAttachments: [OpenClawChatEditorAttachment]?,
        incomplete: Bool = false)
    {
        self.attachments = (editorAttachments ?? []).enumerated().compactMap { index, attachment in
            guard let contentType = UTType(mimeType: attachment.mimeType) else { return nil }
            let isImage = contentType.conforms(to: .image)
            let isDocument = attachment.mimeType.hasPrefix("application/") || attachment.mimeType.hasPrefix("text/")
            let limit = isDocument || attachment.mimeType.hasPrefix("audio/")
                ? GatewayAttachmentLimits.legacyClientFallback.maxBytes : Self.maxAttachmentBytes
            guard attachment.data.utf8.count <= ((limit + 2) / 3) * 4,
                  let data = Data(base64Encoded: attachment.data),
                  data.count <= limit
            else { return nil }
            let fileExtension = contentType.preferredFilenameExtension ?? (isImage ? "img" : "bin")
            return OpenClawPendingAttachment(
                url: nil,
                data: data,
                fileName: attachment.fileName ?? "\(isImage ? "image" : "attachment")-\(index + 1).\(fileExtension)",
                mimeType: attachment.mimeType,
                preview: isImage ? OpenClawPlatformImage(data: data) : nil)
        }
        guard incomplete || self.attachments.count < (editorAttachments?.count ?? 0) else { return }
        let notice = String(
            localized: "An attachment could not be loaded. Review the message and reattach the file before sending.")
        self.composerNoticesBySession[self.visibleComposerKey] = .missingAttachment(notice)
    }

    /// What the composer shows: everything except what a send took at its tap.
    public var composerAttachments: [OpenClawPendingAttachment] {
        self.heldAttachmentIDs.isEmpty ? self.attachments : self.attachments.filter {
            !self.heldAttachmentIDs.contains($0.id)
        }
    }

    public var composerPreparingAttachments: [OpenClawPreparingAttachment] {
        self.heldAttachmentIDs.isEmpty ? self.preparingAttachments : self.preparingAttachments.filter {
            !self.heldAttachmentIDs.contains($0.id)
        }
    }

    /// A tile still preparing goes with the message, which waits for it; a failed tile waits for its retry or
    /// removal. A read without a tile (no tile outside iPhone) still holds the send back.
    var composerPreparationAllowsSend: Bool {
        let tiles = self.composerPreparingAttachments
        return tiles.allSatisfy { $0.failure == nil } && (self.attachmentStagingCount == 0 || !tiles.isEmpty)
    }

    /// True while replacing this model could move an attachment across chats.
    /// An attachment saved in its session's durable draft belongs to that draft instead.
    public var isAttachmentOwnerPinned: Bool {
        self.hasUnsettledAttachments ||
            (!self.attachments.isEmpty && self.composerDraftStorage.key != self.composerDraftKey)
    }

    private var hasUnsettledAttachments: Bool {
        attachmentOwnerIsActive() ||
            isSendingAttachmentDraft ||
            attachmentStagingCount > 0 ||
            attachments.contains { composerDraftStorage.positions[$0.id] == nil }
    }

    public var canCarryNewChatDraft: Bool {
        self.isNewChatDraft && !self.hasUnsettledAttachments
    }

    func canCreateSessionForImmediateSwitch() -> Bool {
        guard !self.isAttachmentOwnerPinned else {
            self.errorText = String(
                localized: "Remove attachments or wait for delivery to resolve before starting a new chat.")
            return false
        }
        return true
    }

    /// Applies external owner changes once recording or staging releases them.
    public func attachmentOwnerActivityChanged() {
        applyDeferredExternalStateIfReady()
    }

    /// File reads and image processing suspend before the attachment exists.
    /// Keep their original chat owner pinned until staging succeeds or fails.
    func beginAttachmentStaging() {
        attachmentStagingCount += 1
    }

    func endAttachmentStaging() {
        precondition(attachmentStagingCount > 0)
        attachmentStagingCount -= 1
        applyDeferredExternalStateIfReady()
    }

    @discardableResult
    public func addVoiceNoteAttachment(fileURL: URL, durationSeconds: Double) async -> Bool {
        let duration = durationSeconds.isFinite ? max(0, durationSeconds) : 0
        let preparation = self.beginAttachmentPreparation(
            fileName: fileURL.lastPathComponent,
            mimeType: "audio/mp4",
            durationSeconds: duration)
        self.beginAttachmentStaging()
        defer {
            self.preparingAttachments.removeAll { $0.id == preparation && $0.failure == nil }
            self.endAttachmentStaging()
        }

        let limits = await self.transport.attachmentLimits() ?? .legacyClientFallback
        guard let attachment = await self.readVoiceNote(
            fileURL, duration: duration, limits: limits, preparation: preparation),
            self.stageAttachment(attachment, limits: limits, preparation: preparation)
        else { return false }
        try? FileManager.default.removeItem(at: fileURL)
        return true
    }

    func sendVoiceNote(_ recording: OpenClawVoiceNoteRecording) async -> Bool {
        let session = self.currentSessionSnapshot()
        let limits = await self.transport.attachmentLimits() ?? .legacyClientFallback
        guard let attachment = await self.readVoiceNote(
            recording.fileURL, duration: recording.durationSeconds, limits: limits),
            self.canSendSeparately else { return false }
        guard await self.sendSeparately(attachment, in: session) else { return false }
        try? FileManager.default.removeItem(at: recording.fileURL)
        return true
    }

    private func readVoiceNote(
        _ fileURL: URL,
        duration: Double,
        limits: GatewayAttachmentLimits,
        preparation: UUID? = nil) async -> OpenClawPendingAttachment?
    {
        let data: Data
        do {
            data = try await Self.readAttachmentData(from: fileURL, maximumBytes: limits.maxBytes)
        } catch ChatAttachmentReadError.tooLarge {
            self.reportAttachmentFailure(
                String(localized: "Voice note is too large to send."),
                preparation: preparation)
            return nil
        } catch {
            chatUILogger.error("voice note read failed: \(error.localizedDescription, privacy: .public)")
            self.reportAttachmentFailure(
                String(localized: "Couldn’t attach voice note. Try recording again."),
                preparation: preparation)
            return nil
        }

        return OpenClawPendingAttachment(
            url: nil,
            data: data,
            fileName: fileURL.lastPathComponent,
            mimeType: "audio/mp4",
            preview: nil,
            durationSeconds: duration.isFinite ? max(0, duration) : 0,
            id: preparation ?? UUID())
    }

    actor AttachmentSourceByteBudget {
        private let limit: Int
        private var used = 0
        private var waiters: [(id: UUID, bytes: Int, continuation: CheckedContinuation<Bool, Never>)] = []

        init(limit: Int) {
            self.limit = max(1, limit)
        }

        func acquire(_ rawBytes: Int) async -> Bool {
            let bytes = min(max(0, rawBytes), self.limit)
            guard bytes > 0 else { return !Task.isCancelled }
            if !Task.isCancelled, self.waiters.isEmpty, self.used + bytes <= self.limit {
                self.used += bytes
                return true
            }
            guard !Task.isCancelled else { return false }
            let id = UUID()
            return await withTaskCancellationHandler {
                await withCheckedContinuation { continuation in
                    if Task.isCancelled {
                        continuation.resume(returning: false)
                        return
                    }
                    if self.waiters.isEmpty, self.used + bytes <= self.limit {
                        self.used += bytes
                        continuation.resume(returning: true)
                        return
                    }
                    self.waiters.append((id: id, bytes: bytes, continuation: continuation))
                }
            } onCancel: {
                Task { await self.cancelWaiter(id: id) }
            }
        }

        func release(_ rawBytes: Int) {
            let bytes = min(max(0, rawBytes), self.limit)
            self.used = max(0, self.used - bytes)
            self.drainWaiters()
        }

        private func cancelWaiter(id: UUID) {
            guard let index = self.waiters.firstIndex(where: { $0.id == id }) else { return }
            let waiter = self.waiters.remove(at: index)
            waiter.continuation.resume(returning: false)
            self.drainWaiters()
        }

        private func drainWaiters() {
            while let first = self.waiters.first, self.used + first.bytes <= self.limit {
                self.waiters.removeFirst()
                self.used += first.bytes
                first.continuation.resume(returning: true)
            }
        }
    }

    private enum PreparedURLAttachment: Sendable {
        case image(PreparedImageOutcome, fileName: String)
        case tooLarge(fileName: String)
        case unreadable(fileName: String)
        case cancelled
    }

    private nonisolated static func readAndPrepareImageURL(
        url: URL,
        fileName: String,
        maximumBytes: Int) -> PreparedURLAttachment
    {
        let data: Data
        do {
            data = try self.readBoundedData(from: url, maximumBytes: maximumBytes)
        } catch ChatAttachmentReadError.tooLarge {
            return .tooLarge(fileName: fileName)
        } catch {
            return .unreadable(fileName: fileName)
        }
        let uti = UTType(filenameExtension: url.pathExtension) ?? .data
        return .image(
            Self.prepareImagePayload(data: data, fileName: fileName, contentType: uti, url: url),
            fileName: fileName)
    }

    private nonisolated static func prepareImageURLAttachment(
        url: URL,
        budget: AttachmentSourceByteBudget,
        maximumSourceBytes: Int = maxImageSourceBytes) async -> PreparedURLAttachment
    {
        let fileName = url.lastPathComponent
        guard url.isFileURL else { return .unreadable(fileName: fileName) }
        let hasSecurityScope = url.startAccessingSecurityScopedResource()
        defer {
            if hasSecurityScope { url.stopAccessingSecurityScopedResource() }
        }
        let initialEstimate: Int
        do {
            let values = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
            guard values.isRegularFile == true else { return .unreadable(fileName: fileName) }
            if let fileSize = values.fileSize {
                if fileSize > maximumSourceBytes {
                    return .tooLarge(fileName: fileName)
                }
                initialEstimate = max(1, fileSize)
            } else {
                initialEstimate = maximumSourceBytes
            }
        } catch {
            return .unreadable(fileName: fileName)
        }

        guard await budget.acquire(initialEstimate) else { return .cancelled }
        if Task.isCancelled {
            await budget.release(initialEstimate)
            return .cancelled
        }
        let firstAttempt = self.readAndPrepareImageURL(
            url: url,
            fileName: fileName,
            maximumBytes: initialEstimate)
        await budget.release(initialEstimate)

        guard case .tooLarge = firstAttempt, initialEstimate < maximumSourceBytes else {
            return firstAttempt
        }
        guard await budget.acquire(maximumSourceBytes) else { return .cancelled }
        if Task.isCancelled {
            await budget.release(maximumSourceBytes)
            return .cancelled
        }
        let fullAttempt = self.readAndPrepareImageURL(
            url: url,
            fileName: fileName,
            maximumBytes: maximumSourceBytes)
        await budget.release(maximumSourceBytes)
        return fullAttempt
    }

    func loadAttachments(
        urls: [URL],
        expectedSession: SessionSnapshot? = nil,
        preparations: [UUID?] = [],
        sourceByteBudgetLimit: Int = maxImageSourceBytes) async
    {
        // One selection owns one policy snapshot. Reacquiring route-dependent
        // limits between files can strand a partially staged batch during recovery.
        let advertisedLimits = await self.transport.attachmentLimits()
        var unreadable: [String] = []
        var oversized: [String] = []
        let limits = advertisedLimits ?? .legacyClientFallback
        let budgetLimit = max(1, sourceByteBudgetLimit)
        let budget = AttachmentSourceByteBudget(limit: budgetLimit)
        await self.runOrderedConcurrentBatch(
            count: urls.count,
            preparations: preparations,
            shouldContinue: { self.ownsAttachmentSession(expectedSession) },
            step: { index -> OrderedAttachmentStep<PreparedURLAttachment> in
                let preparation = index < preparations.count ? preparations[index] : nil
                if self.isAttachmentPreparationRemoved(preparation) { return .skip }
                let url = urls[index]
                let mimeType = Self.mimeType(for: url) ?? "application/octet-stream"
                guard mimeType.hasPrefix("image/") else { return .deferSequential }
                return .run {
                    await Self.prepareImageURLAttachment(
                        url: url,
                        budget: budget,
                        maximumSourceBytes: Self.maxImageSourceBytes)
                }
            },
            commit: { index, outcome in
                let preparation = index < preparations.count ? preparations[index] : nil
                guard !self.isAttachmentPreparationRemoved(preparation) else { return }
                switch outcome {
                case .skipped, .value(.cancelled):
                    return
                case .deferred:
                    let url = urls[index]
                    let fileName = url.lastPathComponent
                    let mimeType = Self.mimeType(for: url) ?? "application/octet-stream"
                    guard await budget.acquire(budgetLimit) else { return }
                    let result: Result<Void, Error>
                    do {
                        try await self.addFileAttachment(
                            url: url,
                            fileName: fileName,
                            mimeType: mimeType,
                            advertisedLimits: advertisedLimits,
                            expectedSession: expectedSession,
                            preparation: preparation)
                        result = .success(())
                    } catch {
                        result = .failure(error)
                    }
                    await budget.release(budgetLimit)
                    if case let .failure(error) = result {
                        guard self.ownsAttachmentSession(expectedSession) else { return }
                        if case ChatAttachmentReadError.tooLarge = error {
                            self.recordURLAttachmentFailure(
                                .tooLarge,
                                fileName: fileName,
                                preparation: preparation,
                                oversized: &oversized,
                                unreadable: &unreadable)
                        } else {
                            self.recordURLAttachmentFailure(
                                .unreadable,
                                fileName: fileName,
                                preparation: preparation,
                                oversized: &oversized,
                                unreadable: &unreadable)
                        }
                    }
                case let .value(prepared):
                    self.commitPreparedURLAttachment(
                        prepared,
                        limits: limits,
                        expectedSession: expectedSession,
                        preparation: preparation,
                        oversized: &oversized,
                        unreadable: &unreadable)
                }
            })
        guard self.ownsAttachmentSession(expectedSession) else { return }
        let errors = [
            unreadable.isEmpty ? nil : String(
                format: String(localized: "Couldn’t attach %@."), Self.attachmentNames(unreadable)),
            oversized.isEmpty ? nil : String(
                format: String(localized: "Too large to send: %@"), Self.attachmentNames(oversized)),
        ].compactMap(\.self)
        if !errors.isEmpty { self.errorText = errors.joined(separator: "\n") }
    }

    private func recordURLAttachmentFailure(
        _ error: ChatAttachmentReadError,
        fileName: String,
        preparation: UUID?,
        oversized: inout [String],
        unreadable: inout [String])
    {
        switch error {
        case .tooLarge:
            if preparation != nil {
                self.reportAttachmentFailure(
                    Self.tooLargeMessage(fileName, preparation: preparation),
                    preparation: preparation)
            } else {
                oversized.append(fileName)
            }
        case .unreadable:
            if preparation != nil {
                self.reportAttachmentFailure(
                    Self.couldNotAttachMessage(fileName, preparation: preparation),
                    preparation: preparation,
                    transient: true)
            } else {
                unreadable.append(fileName)
            }
        }
    }

    private func commitPreparedURLAttachment(
        _ prepared: PreparedURLAttachment,
        limits: GatewayAttachmentLimits,
        expectedSession: SessionSnapshot?,
        preparation: UUID?,
        oversized: inout [String],
        unreadable: inout [String])
    {
        switch prepared {
        case let .image(outcome, fileName):
            let error = self.commitPreparedImage(
                outcome,
                limits: limits,
                expectedSession: expectedSession,
                preparation: preparation)
            if preparation == nil {
                switch error {
                case .tooLarge: oversized.append(fileName)
                case .unreadable: unreadable.append(fileName)
                case nil: break
                }
            }
        case let .tooLarge(fileName):
            self.recordURLAttachmentFailure(
                .tooLarge,
                fileName: fileName,
                preparation: preparation,
                oversized: &oversized,
                unreadable: &unreadable)
        case let .unreadable(fileName):
            self.recordURLAttachmentFailure(
                .unreadable,
                fileName: fileName,
                preparation: preparation,
                oversized: &oversized,
                unreadable: &unreadable)
        case .cancelled:
            break
        }
    }

    private static func attachmentNames(_ names: [String]) -> String {
        let more = names.count > 3 ? String(format: String(localized: " +%@"), String(names.count - 3)) : ""
        return names.prefix(3).joined(separator: ", ") + more
    }

    nonisolated static func mimeType(for url: URL) -> String? {
        let ext = url.pathExtension
        guard !ext.isEmpty else { return nil }
        return (UTType(filenameExtension: ext) ?? .data).preferredMIMEType
    }

    @discardableResult
    private func stageImageAttachment(
        url: URL?,
        data: Data,
        fileName: String,
        mimeType: String,
        advertisedLimits: GatewayAttachmentLimits?,
        expectedSession: SessionSnapshot? = nil,
        preparation: UUID? = nil) async -> ChatAttachmentReadError?
    {
        let limits = advertisedLimits ?? .legacyClientFallback
        guard self.ownsAttachmentSession(expectedSession) else { return nil }
        let uti = if let url {
            UTType(filenameExtension: url.pathExtension) ?? .data
        } else {
            UTType(mimeType: mimeType) ?? .data
        }
        let outcome = await Task.detached(priority: .userInitiated) {
            Self.prepareImagePayload(data: data, fileName: fileName, contentType: uti, url: url)
        }.value
        return self.commitPreparedImage(
            outcome,
            limits: limits,
            expectedSession: expectedSession,
            preparation: preparation)
    }

    func imageAttachmentForComment(_ image: OpenClawPendingAttachment, in session: SessionSnapshot)
        async -> OpenClawPendingAttachment?
    {
        let limits = await self.transport.attachmentLimits() ?? .legacyClientFallback
        guard image.data.count > min(limits.maxBytes, limits.maxImageBytes) else { return image }
        return try? await self.processedImageAttachment(
            data: image.data,
            fileName: image.fileName,
            url: image.url,
            type: image.type,
            limits: limits,
            expectedSession: session)
    }

    private func processedImageAttachment(
        data: Data,
        fileName: String,
        url: URL?,
        type: String = "file",
        limits: GatewayAttachmentLimits,
        expectedSession: SessionSnapshot?,
        preparation: UUID? = nil)
        async throws(ChatAttachmentReadError) -> OpenClawPendingAttachment?
    {
        let processed: (data: Data, preview: OpenClawPlatformImage?)
        do {
            let encoded = try await Task.detached(priority: .userInitiated) {
                let result = try ChatImageProcessor.processForUploadWithImage(data: data)
                return (
                    data: result.data,
                    previewPixels: ChatMediaImageDecoder.composerPreviewPixels(from: result.image))
            }.value
            processed = (encoded.data, encoded.previewPixels.map(ChatMediaImageDecoder.platformImage))
        } catch {
            guard self.ownsAttachmentSession(expectedSession) else { return nil }
            self.reportAttachmentFailure(
                preparation == nil
                    ? String(
                        format: String(localized: "Could not process %1$@: %2$@"),
                        fileName,
                        error.localizedDescription)
                    : Self.imageProcessingMessage(error, fileName: fileName),
                preparation: preparation)
            throw .unreadable
        }

        // Image processing runs off actor. Revalidate the draft owner before
        // publishing either the attachment or any session-scoped error state.
        guard self.ownsAttachmentSession(expectedSession) else { return nil }
        return try self.preparedImageAttachment(
            processed.data,
            preview: processed.preview,
            fileName: fileName,
            url: url,
            type: type,
            limits: limits,
            preparation: preparation)
    }

    func addProcessedCameraImage(
        _ data: Data,
        fileName: String,
        for session: SessionSnapshot,
        preparation: UUID?) async
    {
        guard self.isCurrentSession(session) else { return }
        self.beginAttachmentStaging()
        defer { self.endAttachmentStaging() }
        let preview = await Task.detached(priority: .userInitiated) {
            ChatMediaImageDecoder.decodeComposerPreview(data)
        }.value
        let limits = await self.transport.attachmentLimits() ?? .legacyClientFallback
        guard !Task.isCancelled, self.isCurrentSession(session), !self.isAttachmentPreparationRemoved(preparation)
        else { return }
        guard let attachment = try? self.preparedImageAttachment(
            data,
            preview: preview,
            fileName: fileName,
            url: nil,
            type: "file",
            limits: limits,
            preparation: preparation)
        else { return }
        self.stageAttachment(attachment, limits: limits, preparation: preparation)
    }

    private func preparedImageAttachment(
        _ processed: Data,
        preview: OpenClawPlatformImage?,
        fileName: String,
        url: URL?,
        type: String,
        limits: GatewayAttachmentLimits,
        preparation: UUID?)
        throws(ChatAttachmentReadError) -> OpenClawPendingAttachment
    {
        if processed.count > limits.maxImageBytes {
            self.reportAttachmentFailure(
                Self.tooLargeMessage(fileName, preparation: preparation),
                preparation: preparation)
            throw .tooLarge
        }

        let outputFileName: String = {
            let baseName = (fileName as NSString).deletingPathExtension
            return baseName.isEmpty ? "image.jpg" : "\(baseName).jpg"
        }()

        return OpenClawPendingAttachment(
            url: url,
            data: processed,
            fileName: outputFileName,
            mimeType: "image/jpeg",
            type: type,
            preview: preview,
            id: preparation ?? UUID())
    }

    func addVideoAttachment(
        url: URL,
        fileName: String,
        mimeType: String,
        expectedSession: SessionSnapshot? = nil,
        preparation: UUID? = nil) async
    {
        guard self.ownsAttachmentSession(expectedSession) else { return }
        let limits = await transport.attachmentLimits() ?? .legacyClientFallback
        guard self.ownsAttachmentSession(expectedSession), !self.isAttachmentPreparationRemoved(preparation) else {
            return
        }
        let videoBudget = limits.maxVideoUploadBytes ?? limits.maxBytes
        let available = attachments.reduce(videoBudget) { max(0, $0 - $1.data.count) }
        do {
            let copy = try await ChatPickedVideo.compressedCopy(of: url, maxBytes: available)
            defer {
                if let copy {
                    try? FileManager.default.removeItem(at: copy)
                }
            }
            guard !self.isAttachmentPreparationRemoved(preparation) else { return }
            try await self.addFileAttachment(
                url: copy ?? url,
                fileName: copy == nil ? fileName : (fileName as NSString).deletingPathExtension + ".mp4",
                mimeType: copy == nil ? mimeType : "video/mp4",
                advertisedLimits: limits,
                expectedSession: expectedSession,
                preparation: preparation)
        } catch let ChatPickedVideo.PreparationError.tooLarge(bytes) {
            guard self.ownsAttachmentSession(expectedSession) else { return }
            let size = ByteCountFormatter()
            size.countStyle = .file
            size.allowsNonnumericFormatting = false
            let format = if available < videoBudget {
                String(localized: """
                This video is %1$@ and only %2$@ is left in this message. \
                Remove other attachments and select it again, or choose a smaller video.
                """)
            } else {
                String(localized: "This video is %1$@, over the %2$@ limit for a message. Choose a smaller video.")
            }
            self.reportAttachmentFailure(
                String(
                    format: format,
                    size.string(fromByteCount: Int64(bytes)),
                    size.string(fromByteCount: Int64(available))),
                preparation: preparation)
        } catch ChatAttachmentReadError.tooLarge {
            guard self.ownsAttachmentSession(expectedSession) else { return }
            self.reportAttachmentFailure(
                Self.tooLargeMessage(fileName, preparation: preparation),
                preparation: preparation)
        } catch {
            guard self.ownsAttachmentSession(expectedSession) else { return }
            self.reportAttachmentFailure(
                Self.couldNotAttachMessage(fileName, preparation: preparation),
                preparation: preparation,
                transient: true)
        }
    }

    private func addFileAttachment(
        url: URL,
        fileName: String,
        mimeType: String,
        advertisedLimits: GatewayAttachmentLimits?,
        expectedSession: SessionSnapshot?,
        preparation: UUID? = nil) async throws
    {
        let limits = advertisedLimits ?? .legacyClientFallback
        guard self.ownsAttachmentSession(expectedSession) else { return }
        let hasSecurityScope = url.startAccessingSecurityScopedResource()
        defer {
            if hasSecurityScope { url.stopAccessingSecurityScopedResource() }
        }
        let isImage = mimeType.hasPrefix("image/")
        let fileLimit = mimeType.hasPrefix("video/") ? (limits.maxVideoUploadBytes ?? limits.maxBytes) : limits.maxBytes
        let maximumSourceBytes = isImage ? Self.maxImageSourceBytes : fileLimit
        let data = try await Self.readAttachmentData(from: url, maximumBytes: maximumSourceBytes)
        guard self.ownsAttachmentSession(expectedSession) else { return }
        if isImage {
            if let error = await self.stageImageAttachment(
                url: url,
                data: data,
                fileName: fileName,
                mimeType: mimeType,
                advertisedLimits: advertisedLimits,
                expectedSession: expectedSession,
                preparation: preparation)
            {
                throw error
            }
            return
        }

        let video = mimeType.hasPrefix("video/") ? await Self.videoPreview(url: url) : nil
        guard self.ownsAttachmentSession(expectedSession) else { return }
        var attachment = OpenClawPendingAttachment(
            url: nil,
            data: data,
            fileName: fileName,
            mimeType: mimeType,
            preview: video.map {
                #if canImport(UIKit)
                return OpenClawPlatformImage(cgImage: $0.poster)
                #else
                return OpenClawPlatformImage(cgImage: $0.poster, size: .zero)
                #endif
            },
            durationSeconds: video?.duration,
            id: preparation ?? UUID())
        attachment.videoPixelSize = video?.size
        guard self.stageAttachment(attachment, limits: limits, preparation: preparation)
        else { throw ChatAttachmentReadError.tooLarge }
    }

    private func ownsAttachmentSession(_ expectedSession: SessionSnapshot?) -> Bool {
        expectedSession.map(self.isCurrentSession) ?? true
    }

    private nonisolated static func readAttachmentData(from url: URL, maximumBytes: Int) async throws -> Data {
        try await Task.detached(priority: .userInitiated) {
            try self.readBoundedData(from: url, maximumBytes: maximumBytes)
        }.value
    }

    nonisolated static func readImageSource(from url: URL) throws -> Data {
        try self.readBoundedData(from: url, maximumBytes: self.maxImageSourceBytes)
    }

    private nonisolated static func readBoundedData(from url: URL, maximumBytes: Int) throws -> Data {
        guard url.isFileURL else { throw ChatAttachmentReadError.unreadable }
        let values = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        guard values.isRegularFile == true else { throw ChatAttachmentReadError.unreadable }
        if let fileSize = values.fileSize, fileSize > maximumBytes {
            throw ChatAttachmentReadError.tooLarge
        }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        // A file can grow after the metadata check; enforce the source
        // budget on the bytes actually read, before resizing or encoding.
        let data = try handle.read(upToCount: maximumBytes + 1) ?? Data()
        if data.count > maximumBytes {
            throw ChatAttachmentReadError.tooLarge
        }
        guard !data.isEmpty else { throw ChatAttachmentReadError.unreadable }
        return data
    }

    private nonisolated static func videoPreview(url: URL) async
    -> (poster: CGImage, size: CGSize, duration: Double?)? {
        await Task.detached(priority: .userInitiated) {
            do {
                let asset = AVURLAsset(url: url)
                let duration = try? await asset.load(.duration).seconds
                let generator = AVAssetImageGenerator(asset: asset)
                generator.appliesPreferredTrackTransform = true
                generator.maximumSize = CGSize(width: 640, height: 640)
                let image = try await generator.image(at: .zero).image
                guard let track = try await asset.loadTracks(withMediaType: .video).first else { return nil }
                let (size, transform) = try await track.load(.naturalSize, .preferredTransform)
                let displaySize = CGRect(origin: .zero, size: size).applying(transform).size
                return (image, displaySize, duration.flatMap { $0.isFinite && $0 > 0 ? $0 : nil })
            } catch {
                return nil
            }
        }.value
    }
}
