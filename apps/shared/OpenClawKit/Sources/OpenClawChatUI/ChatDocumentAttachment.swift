#if os(iOS)
import Foundation
import OpenClawKit
import QuickLook
import SwiftUI
import UniformTypeIdentifiers

struct ChatDocumentAttachment: View {
    enum Source {
        case remote(String)
        case inline(String)
    }

    enum Detail: Equatable {
        case metadata, downloading, retry, unavailable

        init(phase: Phase, offline: Bool) {
            switch phase {
            case .unavailable: self = .unavailable
            case .downloading: self = .downloading
            case .failed where !offline: self = .retry
            default: self = .metadata
            }
        }
    }

    enum Phase: Equatable {
        case ready, downloading, failed, unavailable

        init(error: Error) {
            if let failure = error as? OpenClawChatMediaArtifactLoader.LoadError,
               [.requestFailed(statusCode: 404), .requestFailed(statusCode: 410)].contains(failure)
            {
                self = .unavailable
            } else if let reason = (error as? GatewayResponseError)?.details["type"]?.stringValue,
                      ["artifact_not_found", "artifact_file_expired", "artifact_download_unsupported"].contains(reason)
            {
                self = .unavailable
            } else {
                self = .failed
            }
        }
    }

    let name: String
    let mimeType: String
    let sizeBytes: Int?
    let source: Source?
    let resolverReady: Bool
    let load: @MainActor @Sendable (String) async throws -> OpenClawChatLoadedMedia?

    @State private var phase = Phase.ready
    @State private var preview: ChatDownloadedFile?
    @State private var downloadedSize: Int?

    private var offline: Bool {
        if case .remote = self.source { return !self.resolverReady }
        return false
    }

    var body: some View {
        Button { self.phase = .downloading } label: {
            ChatResourceTile(name: self.name, nameLineLimit: 2) {
                if self.phase == .downloading {
                    ProgressView()
                } else {
                    OpenClawChatPickerAttachmentMetadata.glyph(mimeType: self.mimeType, fileName: self.name)
                }
            } detail: {
                switch Detail(phase: self.phase, offline: self.offline) {
                case .unavailable:
                    Text("Unavailable")
                case .downloading:
                    Text("Downloading…")
                case .retry:
                    Text("Couldn’t download · **Try again**")
                case .metadata:
                    Text(verbatim: Self.metadata(
                        name: self.name,
                        mimeType: self.mimeType,
                        size: self.sizeBytes ?? self.downloadedSize))
                }
            } trailing: {
                if case .remote = self.source, self.phase == .ready, !self.offline {
                    Image(systemName: "arrow.down.circle").accessibilityHidden(true)
                }
            }
        }
        .buttonStyle(.plain)
        .disabled(self.source == nil || self.offline || self.phase == .downloading || self.phase == .unavailable)
        .opacity(self.phase == .unavailable ? 0.6 : 1)
        .accessibilityIdentifier("chat-file-download")
        .quickLookPreview(Binding(get: { self.preview?.url }, set: { if $0 == nil { self.preview = nil } }))
        .onChange(of: self.offline) { _, offline in
            if offline, self.phase == .downloading { self.phase = .ready }
        }
        .task(id: self.phase) {
            guard self.phase == .downloading, let source else { return }
            do {
                let file: ChatDownloadedFile
                let count: Int
                let name = self.name
                switch source {
                case let .remote(id):
                    guard case let .data(media) = try await self.load(id) else {
                        throw OpenClawChatMediaArtifactLoader.LoadError.invalidResponse
                    }
                    try Task.checkCancellation()
                    count = media.data.count
                    file = try await Task.detached(priority: .userInitiated) {
                        try ChatDownloadedFile(data: media.data, fileName: name)
                    }.value
                case let .inline(encoded):
                    (file, count) = try await Task.detached(priority: .userInitiated) {
                        guard let bytes = Data(base64Encoded: encoded) else {
                            throw OpenClawChatMediaArtifactLoader.LoadError.invalidSource
                        }
                        return try (ChatDownloadedFile(data: bytes, fileName: name), bytes.count)
                    }.value
                }
                try Task.checkCancellation()
                self.downloadedSize = count
                self.preview = file
                self.phase = .ready
            } catch {
                if !Task.isCancelled { self.phase = error is CancellationError ? .ready : Phase(error: error) }
            }
        }
        .onDisappear { if self.phase == .downloading { self.phase = .ready } }
    }

    static func metadata(name: String, mimeType: String, size: Int?) -> String {
        let ext = (name as NSString).pathExtension
        let mime = mimeType.components(separatedBy: ";")[0].trimmingCharacters(in: .whitespaces)
        let type = ext.isEmpty ? UTType(mimeType: mime)?.preferredFilenameExtension : ext
        let label = type?.uppercased() ?? String(localized: "File")
        guard let size, size >= 0 else { return label }
        let bytes = ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file)
        return [label, bytes].joined(separator: " · ")
    }
}
#endif
