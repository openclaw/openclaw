import CoreGraphics
import Foundation
import ImageIO
import OpenClawChatUI
#if DEBUG
import Synchronization
#endif
import UniformTypeIdentifiers

/// One deterministic collection for transcript and viewer screenshots. No photo library access.
enum PhotoAlbumFixture {
    static var messages: [OpenClawChatMessage]? {
        #if DEBUG
        let now = Date().timeIntervalSince1970 * 1000
        return SinglePhotoFixture.current?.messages ?? self.markdownImage(timestamp: now).map { [$0] }
            ?? self.message(timestamp: now).map { [$0] }
        #else
        nil
        #endif
    }

    #if DEBUG
    static let flag = "--openclaw-photo-album-fixture"
    private static let prefix = "artifact_managed_image_album-"
    private static let inbound = "media://inbound/album-"
    private static let failedCover = Mutex(false)
    private static let failedOriginal = Mutex(false)

    static func original(id: String) throws -> OpenClawChatMediaData? {
        if id == self.prefix + "4",
           ProcessInfo.processInfo.arguments.contains("--openclaw-photo-album-fail-original-once"),
           self.failedOriginal.withLock({ failed in
               defer { failed = true }
               return !failed
           })
        {
            throw URLError(.timedOut)
        }
        return self.image(id: id, side: 768)
    }

    static func thumbnail(id: String) throws -> OpenClawChatMediaData? {
        if ProcessInfo.processInfo.arguments.contains("--openclaw-photo-album-fail-cover-once"),
           [self.prefix + "1", self.inbound + "1"].contains(id),
           self.failedCover.withLock({ failed in
               guard !failed else { return false }
               failed = true
               return true
           })
        {
            throw URLError(.timedOut)
        }
        return self.image(id: id, side: 480)
    }

    static func markdownImage(timestamp: Double) -> OpenClawChatMessage? {
        guard ProcessInfo.processInfo.arguments.contains("--openclaw-markdown-image-fixture") else { return nil }
        let png = [
            "iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAIAAACO1KzYAAAAuElEQVR42u3RQQ0AIAwAselDDG/EIWVBy3SwNTkF17j51Liw",
            "ALAAC7AAC7AACzBgARZgARZgARZgwAIswAIswAIswAIMWIAFWIAFWIAFGLAAC7AAC7AACzBgARZgARZgARZgAQYswAIswAIs",
            "wAIMWIAFWIAFWIAFeDzwOluNAwxYgAVYgAVYgAUYsAALsAALsAALMGABFmABFmABFmABBizAAizAAizAAgxYgAVYgAVYgAUY",
            "sADr0wru0QAnYHv5AwAAAABJRU5ErkJggg==",
        ].joined()
        let text = "Here is the mountain view:\n\n"
            + "![Mountain view](data:image/png;base64,\(png))\n\nThe trail follows the ridge."
        return .init(
            role: "assistant",
            content: [.init(type: "text", text: text)],
            timestamp: timestamp,
            transcriptMessageID: "fixture-markdown-image")
    }

    static func message(timestamp: Double) -> OpenClawChatMessage? {
        let args = ProcessInfo.processInfo.arguments
        guard let flag = args.firstIndex(of: self.flag), args.indices.contains(flag + 1),
              let count = Int(args[flag + 1]), [5, 9, 20].contains(count) else { return nil }
        let user = !args.contains("--openclaw-photo-album-assistant")
        let captioned = !user && args.contains("--openclaw-photo-album-captions")
        let photos = (1...count).map { index in
            OpenClawChatMessageContent(
                type: "image",
                mimeType: "image/png",
                fileName: "Study \(index).png",
                artifactId: user ? nil : self.prefix + String(index),
                url: user ? self.inbound + String(index) : nil,
                alt: captioned ? "Banner \(index)" : "Study \(index)",
                width: 768,
                height: captioned ? 192 : 768)
        }
        var content = photos
        if captioned {
            content = [.init(type: "text", text: "Here are the final banners.")]
            for (index, photo) in photos.enumerated() {
                content.append(.init(type: "text", text: "Banner \(index + 1):"))
                content.append(photo)
            }
        } else if !args.contains("--openclaw-photo-album-no-text") {
            content.append(.init(type: "text", text: "Compare the first image with the last one."))
        }
        return .init(
            role: user ? "user" : "assistant",
            content: content,
            timestamp: timestamp,
            transcriptMessageID: "fixture-album")
    }

    static func image(id: String, side: Int) -> OpenClawChatMediaData? {
        guard ProcessInfo.processInfo.arguments.contains(self.flag),
              let prefix = [self.prefix, self.inbound].first(where: { id.hasPrefix($0) }),
              let index = Int(id.dropFirst(prefix.count)), (1...20).contains(index)
        else { return nil }
        let height = ProcessInfo.processInfo.arguments.contains("--openclaw-photo-album-captions") ? side / 4 : side
        guard let context = CGContext(
            data: nil,
            width: side,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { return nil }
        context.scaleBy(x: CGFloat(side), y: CGFloat(height))
        let hues = [(0.29, 0.53, 0.63), (0.74, 0.46, 0.29), (0.36, 0.54, 0.40), (0.53, 0.44, 0.62)]
        let (r, g, b) = hues[(index - 1) % hues.count]
        context.setFillColor(CGColor(red: r, green: g, blue: b, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: 1, height: 1))
        let x = CGFloat(index % 7) / 12 + 0.15
        context.setFillColor(CGColor(gray: 1, alpha: 0.72))
        context.fillEllipse(in: CGRect(x: x, y: 0.65, width: 0.15, height: 0.15))
        context.setFillColor(CGColor(gray: 0, alpha: 0.42))
        context.move(to: .zero)
        context.addLine(to: CGPoint(x: x, y: 0.58))
        context.addLine(to: CGPoint(x: 1, y: 0.05))
        context.addLine(to: CGPoint(x: 1, y: 0))
        context.closePath()
        context.fillPath()
        let data = NSMutableData()
        guard let image = context.makeImage(),
              let out = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil)
        else { return nil }
        CGImageDestinationAddImage(out, image, nil)
        guard CGImageDestinationFinalize(out) else { return nil }
        return .init(data: data as Data, mimeType: "image/png")
    }
    #endif
}

#if DEBUG
extension LocalFixtureChatTransport {
    func loadImageThumbnail(sessionKey _: String, artifactId: String) async throws -> OpenClawChatMediaData? {
        try PhotoAlbumFixture.thumbnail(id: artifactId)
    }

    func loadMediaArtifact(
        sessionKey _: String,
        artifactId: String,
        kind: OpenClawChatMediaKind,
        playback _: OpenClawChatPlaybackMode?) async throws -> OpenClawChatLoadedMedia?
    {
        if let media = try await ResourceTileFixture.media(id: artifactId) { return media }
        guard kind == .image else { return nil }
        let image = try SinglePhotoFixture.current?.image(id: artifactId) ?? PhotoAlbumFixture.original(id: artifactId)
        return image.map(OpenClawChatLoadedMedia.data)
    }
}
#endif
