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
        case ready(data: Data, previewPixels: CGImage?, fileName: String)
        case empty(fileName: String)
        case tooLarge(fileName: String)
        case unsupported(fileName: String)
        case processFailed(fileName: String, error: Error)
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
        do {
            if self.isVideo {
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
            } else {
                guard let data = try await item.loadTransferable(type: Data.self)
                else { throw OpenClawPickerTransferUnavailable() }
                let metadata = OpenClawChatPickerAttachmentMetadata.resolve(contentType: self.type)
                await owner.viewModel.addImageAttachment(
                    data: data,
                    fileName: "\(self.baseName).\(metadata.fileExtension)",
                    mimeType: metadata.mimeType,
                    for: owner.session,
                    preparation: self.preparation)
            }
        } catch {
            guard owner.viewModel.isCurrentSession(owner.session) else { return }
            chatUILogger.error("photo pick failed: \(error.localizedDescription, privacy: .public)")
            owner.viewModel.reportAttachmentFailure(
                String(localized: "Couldn’t load this attachment. Try again."),
                preparation: self.preparation,
                transient: true)
        }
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
            guard !data.isEmpty else { return .empty(fileName: fileName) }
            if data.count > OpenClawChatViewModel.maxImageSourceBytes {
                return .tooLarge(fileName: fileName)
            }
            let uti = UTType(mimeType: metadata.mimeType) ?? .data
            guard uti.conforms(to: .image) else { return .unsupported(fileName: fileName) }
            do {
                let result = try ChatImageProcessor.processForUploadWithImage(data: data)
                let previewPixels = ChatMediaImageDecoder.composerPreviewPixels(from: result.image)
                return .ready(data: result.data, previewPixels: previewPixels, fileName: fileName)
            } catch {
                return .processFailed(fileName: fileName, error: error)
            }
        } catch {
            return .transferFailed(error)
        }
    }

    func commitPreparedImage(
        _ prepared: PreparedImage,
        limits: GatewayAttachmentLimits,
        owner: OpenClawChatAttachmentCaptureOwner)
    {
        guard owner.viewModel.isCurrentSession(owner.session),
              !owner.viewModel.isAttachmentPreparationRemoved(self.preparation)
        else { return }
        switch prepared {
        case let .ready(data, previewPixels, fileName):
            owner.viewModel.commitPreparedImageAttachment(
                data: data,
                previewPixels: previewPixels,
                fileName: fileName,
                limits: limits,
                for: owner.session,
                preparation: self.preparation)
        case let .empty(fileName):
            owner.viewModel.reportAttachmentFailure(
                OpenClawChatViewModel.couldNotAttachMessage(fileName, preparation: self.preparation),
                preparation: self.preparation,
                transient: true)
        case let .tooLarge(fileName):
            owner.viewModel.reportAttachmentFailure(
                OpenClawChatViewModel.tooLargeMessage(fileName, preparation: self.preparation),
                preparation: self.preparation)
        case let .unsupported(fileName):
            owner.viewModel.reportAttachmentFailure(
                OpenClawChatViewModel.unsupportedImageMessage(fileName),
                preparation: self.preparation)
        case let .processFailed(fileName, error):
            owner.viewModel.reportAttachmentFailure(
                OpenClawChatViewModel.imageProcessingMessage(error, fileName: fileName),
                preparation: self.preparation)
        case let .transferFailed(error):
            chatUILogger.error("photo pick failed: \(error.localizedDescription, privacy: .public)")
            owner.viewModel.reportAttachmentFailure(
                String(localized: "Couldn’t load this attachment. Try again."),
                preparation: self.preparation,
                transient: true)
        }
    }
}
#endif
