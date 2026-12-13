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
        let prose = providers.filter { ShareDocument.representation(in: $0) == nil }
        for provider in prose {
            guard let providerURL = await self.loadURL(from: provider) else { continue }
            sharedURL = providerURL
            providersWithLoadedContent.insert(ObjectIdentifier(provider))
            break
        }

        var sharedText: String?
        for provider in prose {
            guard let providerText = await self.loadText(from: provider) else { continue }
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

    private static func loadURL(from provider: NSItemProvider) async -> URL? {
        if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
           let url = await self.loadURLValue(from: provider), !url.isFileURL
        {
            return url
        }

        if provider.hasItemConformingToTypeIdentifier(UTType.text.identifier),
           let text = await self.loadTextValue(from: provider, typeIdentifier: UTType.text.identifier),
           let url = SharePayloadNormalizer.webURL(from: text)
        {
            return url
        }

        return nil
    }

    private static func loadText(from provider: NSItemProvider) async -> String? {
        for type in [UTType.plainText, .text] {
            if provider.hasItemConformingToTypeIdentifier(type.identifier),
               let text = await self.loadTextValue(from: provider, typeIdentifier: type.identifier)
            {
                return text
            }
        }

        if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
           let url = await self.loadURLValue(from: provider), !url.isFileURL
        {
            return url.absoluteString
        }

        return nil
    }

    private static func loadURLValue(from provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { item, _ in
                continuation.resume(returning: (item as? URL) ?? (item as? String).flatMap(URL.init(string:)))
            }
        }
    }

    private static func loadTextValue(from provider: NSItemProvider, typeIdentifier: String) async -> String? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: typeIdentifier, options: nil) { item, _ in
                continuation.resume(returning: (item as? String) ?? (item as? NSAttributedString)?.string)
            }
        }
    }
}
