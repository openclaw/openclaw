import Foundation
import ImageIO
import Observation
import OpenClawKit
import SwiftUI
import Testing
import UIKit
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct ChatAttachmentRailTests {
    private static let photo = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { context in
        UIColor.gray.setFill()
        context.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
    }

    private static func attachment(
        _ fileName: String,
        _ mimeType: String,
        bytes: Int,
        preview: UIImage? = nil,
        durationSeconds: TimeInterval? = nil) -> OpenClawPendingAttachment
    {
        OpenClawPendingAttachment(
            url: nil,
            data: Data(count: bytes),
            fileName: fileName,
            mimeType: mimeType,
            preview: preview,
            durationSeconds: durationSeconds)
    }

    private static func height(
        _ attachments: [OpenClawPendingAttachment],
        preparing: [OpenClawPreparingAttachment] = [],
        _ typeSize: DynamicTypeSize) -> CGFloat
    {
        let strip = OpenClawChatAttachmentsStrip(attachments: attachments, preparing: preparing, onRemove: { _ in })
            .environment(\.dynamicTypeSize, typeSize)
        return UIHostingController(rootView: strip).sizeThatFits(in: CGSize(width: 402, height: 1000)).height
    }

    @Test func `tiles sit twelve points below the edge and file cards grow with dynamic type`() {
        let image = Self.attachment("IMG_0412.jpg", "image/jpeg", bytes: 10, preview: Self.photo)
        let file = Self.attachment("Q3 planning notes.pdf", "application/pdf", bytes: 2048)

        // Layout rounds to pixels, so compare within half a 3x pixel.
        #expect(abs(Self.height([image], .large) - (12 + 56)) < 0.17)
        #expect(abs(Self.height([image, file], .large) - (12 + 56)) < 0.17)
        #expect(abs(Self.height([image], .accessibility3) - (12 + 56)) < 0.17)
        #expect(Self.height([image, file], .accessibility3) > 12 + 56 + 1)
    }

    @Test func `movie duration shows minutes and seconds, and hours only when needed`() {
        #expect(ChatVideoDurationLabel.clock(7) == "0:07")
        #expect(ChatVideoDurationLabel.clock(84) == "1:24")
        #expect(ChatVideoDurationLabel.clock(3735) == "1:02:15")
    }

    @Test func `remove targets reach the next tile without covering it`() {
        let metrics = ChatAttachmentRailMetrics.self
        #expect(metrics.badgeHitSize == 44)
        #expect(metrics.badgeOverhang == metrics.gap)
    }

    @Test func `file cards name the type and size, and a voice note its length`() {
        let pdf = Self.attachment("Q3 planning notes.pdf", "application/pdf", bytes: 2048)
        let note = Self.attachment("voice-note.m4a", "audio/mp4", bytes: 4096, durationSeconds: 65)
        let bare = Self.attachment("notes", "application/octet-stream", bytes: 2048)

        #expect(ChatAttachmentTile.detail(for: pdf) == "PDF · 2 KB")
        #expect(ChatAttachmentTile.detail(for: note) == "1:05")
        #expect(ChatAttachmentTile.detail(for: bare) == "2 KB")
    }

    @Test func `a tap on a staged photo pages through the draft's photos from their own bytes`() throws {
        let picked = Self.attachment(
            OpenClawChatGeneratedAttachmentName.picked(.photo) + ".jpg", "image/jpeg", bytes: 3, preview: Self.photo)
        let named = Self.attachment("beach.png", "image/png", bytes: 5, preview: Self.photo)
        let pdf = Self.attachment("notes.pdf", "application/pdf", bytes: 2048)
        var failed = OpenClawPreparingAttachment(
            id: UUID(),
            fileName: "photo-3F2A91C4.heic",
            mimeType: "image/heic",
            preview: Self.photo,
            durationSeconds: nil)
        failed.failure = "Couldn’t attach photo-3F2A91C4.heic."
        let preparing = OpenClawPreparingAttachment(
            id: UUID(),
            fileName: "photo-5C77A0B9.heic",
            mimeType: "image/heic",
            preview: Self.photo,
            durationSeconds: nil)
        let tiles = [picked, pdf, named].map(ChatAttachmentTileModel.init)
            + [failed, preparing].map(ChatAttachmentTileModel.init)

        let gallery = ChatAttachmentTileModel.viewerGallery(tiles)
        // Only staged photos open; a file, a failed or a preparing tile does not.
        #expect(gallery.items.map(\.artifactId) == [tiles[0].viewerID, tiles[2].viewerID])
        #expect(tiles.map(\.opensInViewer) == [true, false, true, false, false])
        #expect(gallery.items.map(\.title) == [nil, "beach.png"])
        #expect(gallery.items.allSatisfy { $0.label == "Photo" })
        #expect(try #require(gallery.media[tiles[2].viewerID]).data.count == 5)
        #expect(gallery.media[tiles[2].viewerID]?.mimeType == "image/png")
    }

    @Test func `a tile keeps its size from the pick to the staged attachment`() {
        let photo = OpenClawPreparingAttachment(
            id: UUID(), fileName: "photo-3F2A91C4.heic", mimeType: "image/heic", preview: nil, durationSeconds: nil)
        var video = OpenClawPreparingAttachment(
            id: UUID(), fileName: "video-5C77A0B9.mov", mimeType: "video/quicktime", preview: nil, durationSeconds: nil)
        #expect(abs(Self.height([], preparing: [photo, video], .large) - (12 + 56)) < 0.17)
        video.failure = "Too large to send: video-5C77A0B9.mov"
        #expect(abs(Self.height([], preparing: [photo, video], .large) - (12 + 56)) < 0.17)
        // Only the type is known before the file is read.
        #expect(ChatAttachmentTile.detail(for: ChatAttachmentTileModel(video)) == "MOV")
    }

    @Test func `picked files get tiles at once, stage in place, and fail on their own tile`() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let notes = directory.appendingPathComponent("notes.pdf")
        try Data(count: 2048).write(to: notes)
        let gone = directory.appendingPathComponent("gone.pdf")
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { model.detachTransport() }

        model.addAttachments(urls: [notes, gone])
        #expect(model.preparingAttachments.map(\.fileName) == ["notes.pdf", "gone.pdf"])
        #expect(model.preparingAttachments.allSatisfy { $0.failure == nil })
        let ids = model.preparingAttachments.map(\.id)
        await Self.settled(model)

        #expect(model.attachments.map(\.id) == [ids[0]])
        #expect(model.preparingAttachments.map(\.id) == [ids[1]])
        #expect(model.preparingAttachments.first?.failure == "Couldn’t attach gone.pdf.")
        #expect(model.preparingAttachments.first?.retry != nil)
        #expect(model.errorText == nil)

        model.removeAttachment(ids[1])
        #expect(model.preparingAttachments.isEmpty)
    }

    @Test func `failed attachments can be retried without keeping a discarded chat alive`() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let recoverable = directory.appendingPathComponent("notes.pdf")
        weak var retired: OpenClawChatViewModel?
        do {
            let model = OpenClawChatViewModel(
                sessionKey: "main", transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
            retired = model
            model.addAttachments(urls: [recoverable, directory.appendingPathComponent("gone.pdf")])
            await Self.settled(model)

            let tile = try #require(model.preparingAttachments.first)
            let retry = try #require(tile.retry)
            try Data(count: 2048).write(to: recoverable)
            retry()
            await Self.settled(model)
            #expect(model.attachments.map(\.id) == [tile.id])
            model.removeAttachment(tile.id)
            #expect(model.preparingAttachments.first?.retry != nil)
            #expect(!model.isAttachmentOwnerPinned)
            model.detachTransport()
        }
        #expect(retired == nil)
    }

    @Test func `send works while an image prepares and keeps its muted face once it fails`() {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { model.detachTransport() }
        let tile = model.beginAttachmentPreparation(fileName: "draft.png", mimeType: "image/png")
        let composer = OpenClawChatComposer(
            viewModel: model,
            style: .standard,
            showsSessionSwitcher: false,
            userAccent: nil,
            composerChrome: .clean,
            isComposerEnabled: true,
            isAttachmentInputEnabled: true,
            messagePlaceholder: nil,
            talkControl: nil,
            dictationControl: nil,
            voiceNoteControl: nil)

        // A tile still preparing goes with the message.
        #expect(composer.phonePrimaryRole == .send)
        #expect(composer.canSendMessage)

        model.reportAttachmentFailure("Couldn’t attach draft.png.", preparation: tile)
        #expect(composer.phonePrimaryRole == .send)
        #expect(!composer.canSendMessage)
        #expect(composer.disabledSendButtonFill == OpenClawChatTheme.composerAction.opacity(0.4))
        #expect(composer.sendButtonForeground == OpenClawChatTheme.composerActionInk.opacity(0.7))
    }

    @Test func `removing a tile while it prepares cancels the file`() async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).pdf")
        try Data(count: 2048).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { model.detachTransport() }

        model.addAttachments(urls: [file])
        let id = try #require(model.preparingAttachments.first?.id)
        model.removeAttachment(id)
        await Self.settled(model)

        #expect(model.attachments.isEmpty)
        #expect(model.preparingAttachments.isEmpty)
        #expect(model.errorText == nil)
    }

    @Test func `a failed tile is read once, by its name, and a voice note never by its file name`() {
        var photo = OpenClawPreparingAttachment(
            id: UUID(), fileName: "camera-8B1D07E2.jpg", mimeType: "image/jpeg", preview: nil, durationSeconds: nil)
        photo.failure = OpenClawChatViewModel.couldNotAttachSentence("camera-8B1D07E2.jpg")
        #expect(ChatAttachmentTile.accessibilityValue(for: ChatAttachmentTileModel(photo)).isEmpty)
        photo.failure = "camera-8B1D07E2.jpg is too large to send."
        #expect(ChatAttachmentTile.accessibilityValue(for: ChatAttachmentTileModel(photo)) == photo.failure)

        let note = OpenClawPreparingAttachment(
            id: UUID(), fileName: "voice-note-1F2E.m4a", mimeType: "audio/mp4", preview: nil, durationSeconds: 12)
        #expect(ChatAttachmentTileModel(note).name == "Voice note")
    }

    @Test func `image failures name their case, not the processor's text`() {
        typealias Failure = ChatImageProcessor.ProcessError
        #expect(OpenClawChatViewModel.imageProcessingMessage(Failure.notAnImage, fileName: "a.heic")
            == "a.heic isn’t a supported image.")
        #expect(OpenClawChatViewModel.imageProcessingMessage(Failure.decodeFailed, fileName: "a.heic")
            == "a.heic isn’t a supported image.")
        #expect(OpenClawChatViewModel.imageProcessingMessage(Failure.encodeFailed, fileName: "a.heic")
            == "Couldn’t attach a.heic.")
    }

    @Test func `a file that fits alone but not with the others says so on its tile`() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let small = directory.appendingPathComponent("notes.pdf")
        try Data(count: 100).write(to: small)
        // Sparse: the size check reads the metadata and stops before reading the bytes.
        let huge = directory.appendingPathComponent("archive.zip")
        FileManager.default.createFile(atPath: huge.path, contents: nil)
        let handle = try FileHandle(forWritingTo: huge)
        let maxBytes = GatewayAttachmentLimits.legacyClientFallback.maxBytes
        try handle.truncate(atOffset: UInt64(maxBytes + 1))
        try handle.close()
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { model.detachTransport() }
        model.attachments = [Self.attachment("big.pdf", "application/pdf", bytes: maxBytes - 50)]

        model.addAttachments(urls: [small, huge])
        await Self.settled(model)

        #expect(model.preparingAttachments.map(\.failure) == [
            "notes.pdf is too large to send with the other attachments.",
            "archive.zip is too large to send.",
        ])
        #expect(model.errorText == nil)
    }

    @Test func `a voice note that fails says so by name, with no retry`() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { model.detachTransport() }
        let missing = FileManager.default.temporaryDirectory.appendingPathComponent("voice-note-\(UUID()).m4a")
        await model.addVoiceNoteAttachment(fileURL: missing, durationSeconds: 4)
        let tooLong = FileManager.default.temporaryDirectory.appendingPathComponent("voice-note-\(UUID()).m4a")
        defer { try? FileManager.default.removeItem(at: tooLong) }
        try Data().write(to: tooLong)
        let handle = try FileHandle(forWritingTo: tooLong)
        try handle.truncate(atOffset: UInt64(GatewayAttachmentLimits.legacyClientFallback.maxBytes + 1))
        try handle.close()
        await model.addVoiceNoteAttachment(fileURL: tooLong, durationSeconds: 300)

        #expect(model.preparingAttachments.map(\.failure) == [
            "Couldn’t attach voice note. Try recording again.",
            "Voice note is too large to send.",
        ])
        #expect(model.preparingAttachments.allSatisfy { $0.retry == nil })
        #expect(model.errorText == nil)
    }

    @Test func `a rejected picker video keeps its warning with its original draft`() async throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("oversized-\(UUID().uuidString).mp4")
        defer { try? FileManager.default.removeItem(at: url) }
        FileManager.default.createFile(atPath: url.path, contents: nil)
        let handle = try FileHandle(forWritingTo: url)
        let maxBytes = GatewayAttachmentLimits.legacyClientFallback.maxBytes
        try handle.truncate(atOffset: UInt64(maxBytes + 1_000_000))
        try handle.close()

        let first = "agent:main:video-caption"
        let second = "agent:main:other-chat"
        let model = OpenClawChatViewModel(
            sessionKey: first,
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { model.detachTransport() }
        model.input = "Keep this caption"
        let budgetAttachment = Self.attachment("existing.pdf", "application/pdf", bytes: maxBytes)
        model.attachments = [budgetAttachment]
        let tile = try #require(model.beginAttachmentPreparation(fileName: "video-random.mp4", mimeType: "video/mp4"))
        await model.addVideoAttachment(
            url: url,
            fileName: "video-random.mp4",
            mimeType: "video/mp4",
            sourceFileName: "clip.mp4",
            preparation: tile)
        let warning = try #require(model.composerPreparingAttachments.first)
        #expect(warning.fileName == "clip.mp4")
        #expect(warning.failure?.contains("left in this message") == true)
        #expect(warning.retry == nil)
        #expect(!model.composerPreparationAllowsSend)
        #expect(model.send() == nil)
        #expect(model.input == "Keep this caption")

        model.removeAttachment(budgetAttachment.id)
        #expect(!model.composerPreparationAllowsSend)
        model.switchSession(to: second)
        #expect(model.sessionKey == second)
        #expect(model.composerPreparingAttachments.isEmpty)
        #expect(model.composerPreparationAllowsSend)

        let replacement = OpenClawChatViewModel(
            sessionKey: first,
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { replacement.detachTransport() }
        model.copyRejectedVideoTiles(to: replacement, keepsVisibleDraft: false)
        #expect(replacement.composerPreparingAttachments.map(\.id) == [tile])

        model.switchSession(to: first)
        #expect(model.composerPreparingAttachments.map(\.id) == [tile])
        #expect(!model.composerPreparationAllowsSend)
        model.removeAttachment(tile)
        #expect(model.composerPreparingAttachments.isEmpty)
        #expect(model.composerPreparationAllowsSend)
        #expect(model.input == "Keep this caption")
    }

    @Test func `composer images keep small previews and original draft bytes`() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let store = databases.store(gatewayID: "attachment-preview-test")
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:preview",
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()),
            outbox: store)
        defer { model.detachTransport() }
        model.syncComposerDraftKey()
        await model.composerDraftSync.load?.value
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let input = UIGraphicsImageRenderer(size: CGSize(width: 2400, height: 1800), format: format)
            .jpegData(withCompressionQuality: 0.9) { context in
                UIColor.systemBlue.setFill()
                context.fill(CGRect(x: 0, y: 0, width: 2400, height: 1800))
                UIColor.systemYellow.setFill()
                context.fill(CGRect(x: 0, y: 0, width: 600, height: 450))
            }
        let expected = try ChatImageProcessor.processForUpload(data: input)
        for index in 0..<6 {
            model.addImageAttachment(data: input, fileName: "photo-\(index).jpg", mimeType: "image/jpeg")
            await Self.settled(model)
        }
        #expect(model.attachments.count == 6)
        #expect(model.attachments.allSatisfy { $0.data == expected })
        let pixels = model.attachments.compactMap { $0.preview?.cgImage }.reduce(0) {
            $0 + $1.width * $1.height
        }
        #expect(pixels == 6 * 224 * 168)
        let gallery = ChatAttachmentTileModel.viewerGallery(model.attachments.map(ChatAttachmentTileModel.init))
        #expect(gallery.media.count == 6)
        #expect(gallery.media.values.allSatisfy { $0.data == expected })
        model.input = "saved text"
        model.flushComposerDraftText()
        await model.composerDraftWrites?.value
        model.detachTransport()
        await model.composerDraftWrites?.value

        let restored = OpenClawChatViewModel(
            sessionKey: "agent:main:preview",
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()),
            outbox: store)
        defer { restored.detachTransport() }
        restored.syncComposerDraftKey()
        restored.input = "typed during load"
        await restored.composerDraftSync.load?.value
        #expect(restored.input == "saved text\n\ntyped during load")
        #expect(restored.attachments.count == 6)
        #expect(restored.attachments.allSatisfy { $0.data == expected })
        let restoredPixels = restored.attachments.compactMap { $0.preview?.cgImage }.reduce(0) {
            $0 + $1.width * $1.height
        }
        #expect(restoredPixels == 6 * 224 * 168)
        await restored.composerDraftWrites?.value
        restored.attachments = []
        restored.input = "new thought"
        restored.flushComposerDraftText()
        await restored.composerDraftWrites?.value
        let command = OpenClawChatOutboxCommand(
            id: UUID().uuidString,
            sessionKey: restored.sessionKey,
            agentID: "main",
            text: "queued thought",
            attachments: [.init(type: "file", mimeType: "image/jpeg", fileName: "queued.jpg", data: expected)],
            thinking: "off",
            createdAt: Date().timeIntervalSince1970,
            status: .queued,
            retryCount: 0,
            lastError: nil)
        #expect(await store.enqueueCommand(command))
        let moved = await restored.moveOutboxCommandToComposerDraft(
            command, key: restored.visibleComposerKey, restoring: nil, notice: nil, isStillAllowed: { true })
        guard case .moved = moved else {
            Issue.record("The queued image did not return to the composer")
            return
        }
        #expect(restored.input == "new thought\n\nqueued thought")
        #expect(restored.attachments.map(\.data) == [expected])
        #expect(restored.attachments.first?.preview?.cgImage?.width == 224)
        #expect(restored.attachments.first?.preview?.cgImage?.height == 168)
        await restored.composerDraftWrites?.value
    }

    @Test func `composer preview keeps panoramas small sources and orientation`() throws {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        for size in [
            CGSize(width: 1600, height: 1600), CGSize(width: 1600, height: 1200),
            CGSize(width: 1600, height: 800), CGSize(width: 1500, height: 500),
            CGSize(width: 1600, height: 200), CGSize(width: 200, height: 1600),
            CGSize(width: 80, height: 60), CGSize(width: 60, height: 80),
        ] {
            let data = UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.9) {
                UIColor.systemBlue.setFill()
                $0.fill(CGRect(origin: .zero, size: size))
            }
            let image = try #require(ChatMediaImageDecoder.decodeComposerPreview(data)?.cgImage)
            #expect(min(image.width, image.height) >= min(Int(min(size.width, size.height)), 168))
            #expect(max(image.width, image.height) <= Int(max(size.width, size.height)))
            #expect(abs(Double(image.width) / Double(image.height) - size.width / size.height) < 0.01)
        }
        let source = UIGraphicsImageRenderer(size: CGSize(width: 1600, height: 1200), format: format).image {
            UIColor.systemBlue.setFill()
            $0.fill(CGRect(x: 0, y: 0, width: 1600, height: 1200))
            UIColor.systemYellow.setFill()
            $0.fill(CGRect(x: 0, y: 0, width: 800, height: 600))
        }
        for orientation in [1, 6, 8] {
            let bytes = NSMutableData()
            let destination = try #require(CGImageDestinationCreateWithData(bytes, "public.jpeg" as CFString, 1, nil))
            try CGImageDestinationAddImage(
                destination, #require(source.cgImage), [kCGImagePropertyOrientation: orientation] as CFDictionary)
            #expect(CGImageDestinationFinalize(destination))
            let image = try #require(ChatMediaImageDecoder.decodeComposerPreview(bytes as Data))
            #expect(image.imageOrientation == .up)
            #expect(image.cgImage?.width == (orientation == 1 ? 224 : 168))
            #expect(image.cgImage?.height == (orientation == 1 ? 168 : 224))
        }
        #expect(ChatMediaImageDecoder.decodeComposerPreview(Data()) == nil)
        #expect(ChatMediaImageDecoder.decodeComposerPreview(Data("not an image".utf8)) == nil)
    }

    /// Waits for staging to end by observing the count, without timers.
    private static func settled(_ model: OpenClawChatViewModel) async {
        while model.attachmentStagingCount > 0 {
            await withCheckedContinuation { continuation in
                withObservationTracking {
                    _ = model.attachmentStagingCount
                } onChange: {
                    Task { @MainActor in continuation.resume() }
                }
            }
        }
    }
}
