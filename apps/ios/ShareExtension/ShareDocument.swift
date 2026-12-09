import Foundation
import UniformTypeIdentifiers

struct ShareDocument: Sendable {
    let fileName: String
    let mimeType: String
    let data: Data

    static let maxBytes = 5_000_000
    private static let formats = [
        "pdf": "application/pdf",
        "txt": "text/plain",
        "md": "text/markdown",
        "html": "text/html",
        "htm": "text/html",
        "csv": "text/csv",
        "json": "application/json",
    ]

    enum Failure: Error { case unreadable, tooLarge }

    @MainActor
    static func representation(in provider: NSItemProvider) -> String? {
        let hasFile = provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
        let named = provider.suggestedName
            .map { Self.formats[($0 as NSString).pathExtension.lowercased()] != nil } ?? false
        for id in provider.registeredTypeIdentifiers {
            guard let type = UTType(id), let ext = type.preferredFilenameExtension,
                  Self.formats[ext.lowercased()] != nil else { continue }
            // A plain string is a draft, not a text file. Preserve the existing text and URL paths.
            if type.conforms(to: .text), !hasFile, !named { continue }
            return id
        }
        return hasFile ? UTType.fileURL.identifier : nil
    }

    @MainActor
    static func load(from provider: NSItemProvider, identifier: String) async throws -> Self {
        let name = provider.suggestedName
        if identifier == UTType.fileURL.identifier {
            return try await withCheckedThrowingContinuation { continuation in
                provider.loadItem(forTypeIdentifier: identifier, options: nil) { @Sendable item, _ in
                    // A raw URL from another app is not a provider-owned copy. Do not let it name
                    // an unrelated file that this extension can already read through its app group.
                    guard let url = item as? URL, url.isFileURL, url.startAccessingSecurityScopedResource() else {
                        continuation.resume(throwing: Failure.unreadable)
                        return
                    }
                    defer { url.stopAccessingSecurityScopedResource() }
                    continuation.resume(with: Result { try Self.read(url: url, name: url.lastPathComponent) })
                }
            }
        }
        return try await withCheckedThrowingContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: identifier) { @Sendable url, _ in
                guard let url else { continuation.resume(throwing: Failure.unreadable)
                    return
                }
                // The provider owns this URL only for the lifetime of its callback.
                let proposed = name.map { ($0 as NSString).lastPathComponent } ?? url.lastPathComponent
                let ext = UTType(identifier)?.preferredFilenameExtension
                let filename = (proposed as NSString).pathExtension.isEmpty && ext != nil
                    ? proposed + "." + (ext ?? "") : proposed
                continuation.resume(with: Result { try Self.read(url: url, name: filename) })
            }
        }
    }

    private static func read(url: URL, name: String) throws -> Self {
        guard url.isFileURL, let mime = formats[(name as NSString).pathExtension.lowercased()],
              try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true
        else { throw Failure.unreadable }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        let data = try handle.read(upToCount: Self.maxBytes + 1) ?? Data()
        guard data.count <= Self.maxBytes else { throw Failure.tooLarge }
        guard !data.isEmpty else { throw Failure.unreadable }
        return Self(fileName: name, mimeType: mime, data: data)
    }
}
