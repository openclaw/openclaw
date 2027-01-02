import CoreGraphics
import CoreTransferable
import Foundation
import OpenClawKit
import SwiftUI
import UniformTypeIdentifiers

#if !os(macOS) && canImport(UIKit)
import PhotosUI

private struct OpenClawVideoTransfer: Sendable, Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(contentType: .movie) { video in
            SentTransferredFile(video.url)
        } importing: { received in
            let fileExtension = received.file.pathExtension
            let destination = FileManager.default.temporaryDirectory
                .appendingPathComponent("openclaw-picker-video-\(UUID().uuidString)")
                .appendingPathExtension(fileExtension.isEmpty ? "mov" : fileExtension)
            try FileManager.default.copyItem(at: received.file, to: destination)
            return OpenClawVideoTransfer(url: destination)
        }
    }
}

private struct OpenClawPickerTransferUnavailable: LocalizedError {
    var errorDescription: String? {
        String(localized: "Couldn’t load this attachment. Try again.")
    }
}

/// One Photos pick and its tile. Loading it again is the tile's retry.
@MainActor
struct OpenClawPhotosPick {
    enum PreparedImage: Sendable {
        case image(OpenClawChatViewModel.PreparedImageOutcome)
        case transferFailed(Error)
    }

    let item: PhotosPickerItem
    let type: UTType
    let baseName: String
    let preparation: UUID?

    var isVideo: Bool {
        self.type.conforms(to: .movie)
    }

    func load(owner: OpenClawChatAttachmentCaptureOwner) async {
        if self.isVideo {
            do {
                guard let transfer = try await item.loadTransferable(type: OpenClawVideoTransfer.self)
                else { throw OpenClawPickerTransferUnavailable() }
                defer { try? FileManager.default.removeItem(at: transfer.url) }
                let metadata = OpenClawChatPickerAttachmentMetadata.resolve(
                    contentType: self.type,
                    transferredFileURL: transfer.url)
                await owner.viewModel.addVideoAttachment(
                    url: transfer.url,
                    fileName: "\(self.baseName).\(metadata.fileExtension)",
                    mimeType: metadata.mimeType,
                    expectedSession: owner.session,
                    preparation: self.preparation)
            } catch {
                self.reportTransferFailure(error, owner: owner)
            }
            return
        }
        owner.viewModel.beginAttachmentStaging()
        defer { owner.viewModel.endAttachmentStaging() }
        let prepared = await Self.prepareImage(item: self.item, type: self.type, baseName: self.baseName)
        await self.commitPreparedImage(prepared, owner: owner)
    }

    nonisolated static func prepareImage(
        item: PhotosPickerItem,
        type: UTType,
        baseName: String) async -> PreparedImage
    {
        let metadata = OpenClawChatPickerAttachmentMetadata.resolve(contentType: type)
        let fileName = "\(baseName).\(metadata.fileExtension)"
        do {
            guard let data = try await item.loadTransferable(type: Data.self)
            else { return .transferFailed(OpenClawPickerTransferUnavailable()) }
            let uti = UTType(mimeType: metadata.mimeType) ?? .data
            return .image(OpenClawChatViewModel.prepareImagePayload(
                data: data,
                fileName: fileName,
                contentType: uti))
        } catch {
            return .transferFailed(error)
        }
    }

    func commitPreparedImage(
        _ prepared: PreparedImage,
        owner: OpenClawChatAttachmentCaptureOwner) async
    {
        switch prepared {
        case let .image(outcome):
            let limits = await owner.viewModel.transport.attachmentLimits() ?? .legacyClientFallback
            guard !owner.viewModel.isAttachmentPreparationRemoved(self.preparation) else { return }
            owner.viewModel.commitPreparedImage(
                outcome,
                limits: limits,
                expectedSession: owner.session,
                preparation: self.preparation)
        case let .transferFailed(error):
            self.reportTransferFailure(error, owner: owner)
        }
    }

    private func reportTransferFailure(_ error: Error, owner: OpenClawChatAttachmentCaptureOwner) {
        guard owner.viewModel.isCurrentSession(owner.session) else { return }
        chatUILogger.error("photo pick failed: \(error.localizedDescription, privacy: .public)")
        owner.viewModel.reportAttachmentFailure(
            String(localized: "Couldn’t load this attachment. Try again."),
            preparation: self.preparation,
            transient: true)
    }
}
#endif
