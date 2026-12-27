import Foundation
import OpenClawKit
import OpenClawProtocol

public enum OpenClawChatMediaArtifactLoader {
    public enum LoadError: Error, Equatable {
        case invalidSource
        case invalidResponse
        case requestFailed(statusCode: Int)
        case unsupportedMediaType
        case payloadTooLarge
    }

    public typealias Download = @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)
    public typealias Source = (url: URL, allowsStreaming: Bool, download: Download)

    public static func load(
        response: ArtifactsDownloadResult,
        kind: OpenClawChatMediaKind,
        playback: OpenClawChatPlaybackMode?,
        ifNoneMatch: String? = nil,
        identifyBufferedMedia: (@Sendable (Data) -> String?)? = nil,
        source: @Sendable (String) async throws -> Source) async throws -> OpenClawChatLoadedMedia
    {
        let declaredMIME = response.artifact.mimetype?.lowercased()
        if playback != .transcode,
           let encoded = response.data?.trimmingCharacters(in: .whitespacesAndNewlines),
           !encoded.isEmpty
        {
            guard response.encoding == "base64",
                  let declaredMIME,
                  kind.acceptsMIMEType(declaredMIME),
                  let data = Data(base64Encoded: encoded)
            else { throw LoadError.invalidResponse }
            guard data.count <= kind.maximumDownloadBytes else { throw LoadError.payloadTooLarge }
            return .data(OpenClawChatMediaData(data: data, mimeType: declaredMIME))
        }

        let source = try await source(response.url?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
        let canStream = source.allowsStreaming && kind == .video &&
            source.url.scheme?.lowercased() == "https" && declaredMIME.map(kind.acceptsMIMEType) == true
        if canStream, playback != .transcode, let declaredMIME {
            return .stream(OpenClawChatMediaStream(
                url: source.url, mimeType: declaredMIME, sizeBytes: response.artifact.sizebytes))
        }

        var request = URLRequest(url: source.url)
        request.timeoutInterval = kind == .video
            ? NativeTimeouts.seconds("chat.videoDownload", default: 60)
            : NativeTimeouts.seconds("chat.mediaDownload", default: 20)
        request.setValue(kind.acceptHeader, forHTTPHeaderField: "Accept")
        if let ifNoneMatch { request.setValue(ifNoneMatch, forHTTPHeaderField: "If-None-Match") }
        if canStream {
            request.setValue("bytes=0-0", forHTTPHeaderField: "Range")
        }
        let (data, http) = try await source.download(request)
        if http.statusCode == 202 {
            return .preparing
        }
        guard (200..<300).contains(http.statusCode) else {
            throw LoadError.requestFailed(statusCode: http.statusCode)
        }
        let mimeType: String
        if let identifyBufferedMedia {
            guard let identified = identifyBufferedMedia(data) else { throw LoadError.unsupportedMediaType }
            mimeType = identified
        } else {
            guard let declared = http.mimeType?.lowercased(), kind.acceptsMIMEType(declared) else {
                throw LoadError.unsupportedMediaType
            }
            mimeType = declared
        }
        if canStream {
            return .stream(OpenClawChatMediaStream(
                url: source.url, mimeType: mimeType, sizeBytes: response.artifact.sizebytes))
        }
        guard data.count <= kind.maximumDownloadBytes else { throw LoadError.payloadTooLarge }
        return .data(OpenClawChatMediaData(
            data: data,
            mimeType: mimeType,
            etag: http.value(forHTTPHeaderField: "ETag")))
    }
}
