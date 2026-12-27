#if os(iOS)
import Foundation
import UniformTypeIdentifiers

extension OpenClawChatAttachmentCaptureOwner {
    @discardableResult
    func addDroppedImages(_ providers: [NSItemProvider]) -> Task<Void, Never>? {
        guard self.viewModel.isCurrentSession(self.session) else { return nil }
        let drops = providers.compactMap { provider -> OpenClawDroppedImage? in
            guard let type = provider.registeredTypeIdentifiers.compactMap(UTType.init)
                .first(where: { $0.conforms(to: .image) })
            else { return nil }
            let metadata = OpenClawChatPickerAttachmentMetadata.resolve(contentType: type)
            let fileName = "\(OpenClawChatGeneratedAttachmentName.picked(.photo)).\(metadata.fileExtension)"
            let preparation = self.viewModel.beginAttachmentPreparation(
                fileName: fileName,
                mimeType: metadata.mimeType)
            let drop = OpenClawDroppedImage(
                provider: provider,
                type: type,
                fileName: fileName,
                mimeType: metadata.mimeType,
                preparation: preparation)
            self.setReload(preparation, drop.load)
            return drop
        }
        guard !drops.isEmpty else { return nil }
        return self.viewModel.runAttachmentPreparation(drops.map(\.preparation)) {
            for drop in drops {
                guard self.viewModel.isCurrentSession(self.session) else { break }
                guard !self.viewModel.isAttachmentPreparationRemoved(drop.preparation) else { continue }
                await drop.load(owner: self)
            }
        }
    }
}

@MainActor
private struct OpenClawDroppedImage {
    let provider: NSItemProvider
    let type: UTType
    let fileName: String
    let mimeType: String
    let preparation: UUID?

    func load(owner: OpenClawChatAttachmentCaptureOwner) async {
        do {
            let data: Data = try await withCheckedThrowingContinuation { continuation in
                self.provider.loadDataRepresentation(forTypeIdentifier: self.type.identifier) { @Sendable data, error in
                    if let data {
                        continuation.resume(returning: data)
                    } else {
                        continuation.resume(throwing: error ?? CocoaError(.fileReadUnknown))
                    }
                }
            }
            guard !Task.isCancelled,
                  owner.viewModel.isCurrentSession(owner.session),
                  !owner.viewModel.isAttachmentPreparationRemoved(self.preparation)
            else { return }
            await owner.viewModel.addImageAttachment(
                data: data,
                fileName: self.fileName,
                mimeType: self.mimeType,
                for: owner.session,
                preparation: self.preparation)
        } catch {
            guard !Task.isCancelled, owner.viewModel.isCurrentSession(owner.session) else { return }
            owner.viewModel.reportAttachmentFailure(
                OpenClawChatViewModel.couldNotAttachMessage(self.fileName, preparation: self.preparation),
                preparation: self.preparation,
                transient: true)
        }
    }
}
#endif
