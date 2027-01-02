#if os(iOS)
import Foundation
import UniformTypeIdentifiers

extension OpenClawChatAttachmentCaptureOwner {
    /// Provider access can end when the drop callback returns, so every read starts before this method does.
    @discardableResult
    func addDroppedImages(_ providers: [NSItemProvider]) -> Task<Void, Never>? {
        guard self.viewModel.isCurrentSession(self.session) else { return nil }
        let drops = providers.compactMap { provider -> OpenClawDroppedImage? in
            let types = provider.registeredTypeIdentifiers.compactMap(UTType.init).filter { $0.conforms(to: .image) }
            guard let type = types.first(where: {
                ChatComposerPasteSupport.decodableTypes.contains($0.identifier)
            }) ?? types.first
            else { return nil }
            let metadata = OpenClawChatPickerAttachmentMetadata.resolve(contentType: type)
            let fileName = "\(OpenClawChatGeneratedAttachmentName.picked(.photo)).\(metadata.fileExtension)"
            return OpenClawDroppedImage(
                source: OpenClawDroppedImage.startReading(provider, type: type),
                fileName: fileName,
                mimeType: metadata.mimeType,
                preparation: self.viewModel.beginAttachmentPreparation(
                    fileName: fileName,
                    mimeType: metadata.mimeType))
        }
        guard !drops.isEmpty else { return nil }
        return self.viewModel.runAttachmentPreparation(drops.map(\.preparation)) {
            for drop in drops {
                guard self.viewModel.isCurrentSession(self.session) else { break }
                guard !self.viewModel.isAttachmentPreparationRemoved(drop.preparation) else { continue }
                await drop.stage(owner: self)
            }
        }
    }
}

@MainActor
private struct OpenClawDroppedImage {
    let source: AsyncThrowingStream<Data, any Error>
    let fileName: String
    let mimeType: String
    let preparation: UUID?

    static func startReading(_ provider: NSItemProvider, type: UTType) -> AsyncThrowingStream<Data, any Error> {
        let (source, continuation) = AsyncThrowingStream.makeStream(of: Data.self)
        provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { @Sendable url, error in
            do {
                guard let url else { throw error ?? CocoaError(.fileReadUnknown) }
                try continuation.yield(OpenClawChatViewModel.readImageSource(from: url))
                continuation.finish()
            } catch {
                continuation.finish(throwing: error)
            }
        }
        return source
    }

    func stage(owner: OpenClawChatAttachmentCaptureOwner) async {
        do {
            for try await data in self.source {
                guard owner.viewModel.isCurrentSession(owner.session),
                      !owner.viewModel.isAttachmentPreparationRemoved(self.preparation)
                else { return }
                await owner.viewModel.addImageAttachment(
                    data: data,
                    fileName: self.fileName,
                    mimeType: self.mimeType,
                    for: owner.session,
                    preparation: self.preparation)
            }
        } catch {
            guard owner.viewModel.isCurrentSession(owner.session) else { return }
            let message = if case ChatAttachmentReadError.tooLarge = error {
                OpenClawChatViewModel.tooLargeMessage(self.fileName, preparation: self.preparation)
            } else {
                OpenClawChatViewModel.couldNotAttachMessage(self.fileName, preparation: self.preparation)
            }
            owner.viewModel.reportAttachmentFailure(message, preparation: self.preparation)
        }
    }
}
#endif
