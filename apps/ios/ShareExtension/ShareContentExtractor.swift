import Foundation
import OpenClawKit
import UniformTypeIdentifiers

struct ExtractedShareProviderContent {
    var payload: SharedContentPayload
    var documents: [ShareDocument]
    var documentTooLarge: Bool
    var imageProviders: [NSItemProvider]
    var attachmentSummary: ShareAttachmentSummary
}

@MainActor
enum ShareContentExtractor {
    static func extract(from items: [NSExtensionItem]) async -> ExtractedShareProviderContent {
        var title: String?
        var attributedContentText: String?
        var providers: [NSItemProvider] = []
        for item in items {
            if title == nil, let candidate = item.attributedTitle?.string, candidate.trimmedNonEmpty != nil {
                title = candidate
            }
            if attributedContentText == nil { attributedContentText = item.attributedContentText?.string }
            providers.append(contentsOf: item.attachments ?? [])
        }

        var providersWithLoadedContent = Set<ObjectIdentifier>()
        var sharedURL: URL?
        var urlProvider: NSItemProvider?
        let prose = providers.filter { ShareDocument.representation(in: $0) == nil }
        for provider in prose {
            if let url = await self.loadURL(from: provider) {
                sharedURL = url
                urlProvider = provider
            } else if let text = await self.loadTextValue(from: provider, type: .text) {
                sharedURL = SharePayloadNormalizer.webURL(from: text)
            }
            guard sharedURL != nil else { continue }
            providersWithLoadedContent.insert(ObjectIdentifier(provider))
            break
        }

        var sharedText: String?
        for provider in prose {
            guard let providerText = await self.loadText(from: provider, includingURL: provider !== urlProvider) else {
                continue
            }
            providersWithLoadedContent.insert(ObjectIdentifier(provider))
            guard let distinctText = SharePayloadNormalizer.distinctProviderText(
                providerText,
                sharedURL: sharedURL)
            else { continue }
            sharedText = distinctText
            break
        }

        var documents: [ShareDocument] = []
        var documentTooLarge = false
        var imageProviders: [NSItemProvider] = []
        var attachmentSummary = ShareAttachmentSummary()
        for provider in providers {
            if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                attachmentSummary.selectedImageCount += 1
                imageProviders.append(provider)
            } else if provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier) {
                attachmentSummary.videoCount += 1
            } else if let id = ShareDocument.representation(in: provider) {
                do {
                    guard documents.isEmpty else { throw ShareDocument.Failure.unreadable }
                    try await documents.append(ShareDocument.load(from: provider, identifier: id))
                } catch ShareDocument.Failure.tooLarge {
                    documentTooLarge = true
                } catch {
                    attachmentSummary.fileCount += 1
                }
            } else {
                // UTI conformance only promises a representation exists; count it as handled
                // only after the provider successfully delivers content we can send.
                attachmentSummary.recordUnclassifiedProvider(
                    didLoadContent: providersWithLoadedContent.contains(ObjectIdentifier(provider)))
            }
        }

        let supplementalTitle = SharePayloadNormalizer.distinctAttributedText(
            attributedContentText,
            sharedText: sharedText,
            sharedURL: sharedURL)
        return ExtractedShareProviderContent(
            payload: SharedContentPayload(title: title ?? supplementalTitle, url: sharedURL, text: sharedText),
            documents: documents,
            documentTooLarge: documentTooLarge,
            imageProviders: imageProviders,
            attachmentSummary: attachmentSummary)
    }

    private static func loadText(from provider: NSItemProvider, includingURL: Bool) async -> String? {
        for type in [UTType.plainText, .text] {
            if let text = await self.loadTextValue(from: provider, type: type) { return text }
        }
        guard includingURL else { return nil }
        return await self.loadURL(from: provider)?.absoluteString
    }

    private static func loadURL(from provider: NSItemProvider) async -> URL? {
        guard provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) else { return nil }
        let url: URL? = await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { @Sendable item, _ in
                continuation.resume(returning: (item as? URL) ?? (item as? String).flatMap(URL.init(string:)))
            }
        }
        guard let url, !url.isFileURL else { return nil }
        return url
    }

    private static func loadTextValue(from provider: NSItemProvider, type: UTType) async -> String? {
        guard provider.hasItemConformingToTypeIdentifier(type.identifier) else { return nil }
        return await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: type.identifier, options: nil) { @Sendable item, _ in
                continuation.resume(returning: (item as? String) ?? (item as? NSAttributedString)?.string)
            }
        }
    }
}
