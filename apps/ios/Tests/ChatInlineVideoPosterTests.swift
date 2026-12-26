import SwiftUI
import UIKit
import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatInlineVideoPosterTests: XCTestCase {
    func testMemoizesValidDurationWithoutReplacingBitmap() {
        let image = UIImage()
        let poster = ChatInlineVideos.Poster(image: image, duration: nil)
        XCTAssertNil(poster.duration)
        for seconds in [0.0, 0.5, 4, 3600] {
            poster.rememberDuration(seconds)
            XCTAssertEqual(poster.duration, seconds)
            XCTAssertTrue(poster.image === image)
        }
    }

    func testInvalidOrMissingDurationDoesNotOverwriteKnownDuration() {
        for duration in [nil, -1, Double.infinity, -Double.infinity, Double.nan] as [Double?] {
            let image = UIImage()
            XCTAssertNil(ChatInlineVideos.Poster(image: image, duration: duration).duration)
            let poster = ChatInlineVideos.Poster(image: image, duration: 4)
            poster.rememberDuration(duration)
            XCTAssertEqual(poster.duration, 4)
        }
    }

    func testEvictionReleasesBitmapAndDurationTogether() {
        let videos = ChatInlineVideos()
        let key = "artifact_managed_media_video" as NSString
        weak var resident: ChatInlineVideos.Poster?
        autoreleasepool {
            let poster = ChatInlineVideos.Poster(image: UIImage(), duration: 4)
            resident = poster
            videos.posters.setObject(poster, forKey: key)
            XCTAssertTrue(videos.posters.object(forKey: key) === poster)
        }
        XCTAssertNotNil(resident)
        videos.posters.removeObject(forKey: key)
        XCTAssertNil(videos.posters.object(forKey: key))
        XCTAssertNil(resident)
    }
}

@MainActor
private final class PosterLoadRequests {
    var count = 0
}

/// Exercise the SwiftUI task as well as the cache entry, without downloading a real video.
@MainActor
final class ChatInlineVideoPosterViewTests: XCTestCase {
    private let artifactID = "artifact_managed_media_11111111-2222-4333-8444-555555555555"

    private func cachedVideos(duration: Double?) -> ChatInlineVideos {
        let videos = ChatInlineVideos()
        let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { context in
            UIColor(red: 1, green: 0, blue: 1, alpha: 1).setFill()
            context.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
        }
        videos.posters.setObject(
            ChatInlineVideos.Poster(image: image, duration: duration),
            forKey: self.artifactID as NSString,
            cost: 8 * 8 * 4)
        return videos
    }

    private func host(
        videos: ChatInlineVideos,
        duration: Double? = nil,
        allowed: Bool = true,
        requests: PosterLoadRequests) throws -> UIWindow
    {
        var fields: [String: Any] = [
            "type": "video", "mimeType": "video/mp4", "artifactId": self.artifactID,
            "width": 640, "height": 360,
        ]
        if let duration { fields["durationSeconds"] = duration }
        let content = try JSONDecoder().decode(
            OpenClawChatMessageContent.self,
            from: JSONSerialization.data(withJSONObject: fields))
        let source = try XCTUnwrap(ChatInlineVideoSource(content, local: nil))
        let root = ChatInlineVideo(
            source: source,
            title: "Video",
            maxWidth: 280,
            resolverReady: true,
            playbackAllowed: { allowed },
            load: {
                requests.count += 1
                throw URLError(.notConnectedToInternet)
            },
            fallback: { Color.black })
            .environment(\.chatInlineVideos, videos)
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let scene = try XCTUnwrap(scenes.first { $0.activationState == .foregroundActive } ?? scenes.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 280, height: 180)
        window.overrideUserInterfaceStyle = .light
        let controller = UIHostingController(rootView: root)
        controller.safeAreaRegions = []
        window.rootViewController = controller
        window.makeKeyAndVisible()
        window.rootViewController?.view.layoutIfNeeded()
        return window
    }

    private func close(_ window: UIWindow) {
        window.isHidden = true
        window.rootViewController = nil
    }

    private func showsPoster(_ window: UIWindow) -> Bool {
        guard let view = window.rootViewController?.view else { return false }
        view.layoutIfNeeded()
        let image = UIGraphicsImageRenderer(bounds: view.bounds).image { _ in
            view.drawHierarchy(in: view.bounds, afterScreenUpdates: true)
        }
        guard let cgImage = image.cgImage,
              let sample = cgImage.cropping(to: CGRect(
                  x: cgImage.width / 4 - 2, y: cgImage.height / 2 - 2, width: 4, height: 4))
        else { return false }
        var pixel = [UInt8](repeating: 0, count: 4)
        return pixel.withUnsafeMutableBytes { bytes in
            guard let context = CGContext(
                data: bytes.baseAddress,
                width: 1,
                height: 1,
                bitsPerComponent: 8,
                bytesPerRow: 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { return false }
            context.draw(sample, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            return bytes[0] > 200 && bytes[1] < 40 && bytes[2] > 200
        }
    }

    private func centerHasPlayGlyph(_ window: UIWindow) -> Bool {
        guard let view = window.rootViewController?.view else { return false }
        view.layoutIfNeeded()
        let image = UIGraphicsImageRenderer(bounds: view.bounds).image { _ in
            view.drawHierarchy(in: view.bounds, afterScreenUpdates: true)
        }
        let side = Int(24 * image.scale)
        guard let cgImage = image.cgImage,
              let sample = cgImage.cropping(to: CGRect(
                  x: cgImage.width / 2 - side / 2, y: cgImage.height / 2 - side / 2, width: side, height: side))
        else { return false }
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        return pixels.withUnsafeMutableBytes { bytes in
            guard let context = CGContext(
                data: bytes.baseAddress,
                width: side,
                height: side,
                bitsPerComponent: 8,
                bytesPerRow: side * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { return false }
            context.draw(sample, in: CGRect(x: 0, y: 0, width: side, height: side))
            return stride(from: 0, to: bytes.count, by: 4).contains {
                max(bytes[$0], bytes[$0 + 1], bytes[$0 + 2]) < 100
            }
        }
    }

    private func settle(until condition: () -> Bool) {
        let deadline = Date(timeIntervalSinceNow: 5)
        while !condition(), Date() < deadline {
            CFRunLoopRunInMode(.defaultMode, 0.02, false)
        }
        XCTAssertTrue(condition(), "The inline video did not reach the expected rendered state")
    }

    func testOnlyPlayablePosterShowsCenterControl() throws {
        let videos = self.cachedVideos(duration: 4)
        let requests = PosterLoadRequests()
        for allowed in [true, false] {
            let window = try self.host(videos: videos, allowed: allowed, requests: requests)
            defer { self.close(window) }
            self.settle { self.showsPoster(window) && self.centerHasPlayGlyph(window) == allowed }
            XCTAssertEqual(requests.count, 0)
        }
    }

    func testRemountedCellUsesDiscoveredDurationWithoutLoadingMedia() throws {
        let videos = self.cachedVideos(duration: 4)
        let requests = PosterLoadRequests()
        for _ in 0..<2 {
            let window = try self.host(videos: videos, requests: requests)
            self.settle { self.showsPoster(window) }
            XCTAssertEqual(requests.count, 0)
            self.close(window)
        }
    }

    func testPayloadDurationWinsWithoutLoadingMedia() throws {
        let videos = self.cachedVideos(duration: 4)
        let requests = PosterLoadRequests()
        let window = try self.host(videos: videos, duration: 5, requests: requests)
        defer { self.close(window) }
        self.settle { self.showsPoster(window) }
        XCTAssertEqual(requests.count, 0)
        XCTAssertEqual(videos.posters.object(forKey: self.artifactID as NSString)?.duration, 5)
    }

    func testMissingDurationDoesNotHideCachedPixelsWhenMetadataLoadFails() throws {
        let videos = self.cachedVideos(duration: nil)
        let requests = PosterLoadRequests()
        let window = try self.host(videos: videos, requests: requests)
        defer { self.close(window) }
        self.settle { requests.count == 1 && self.showsPoster(window) }
        XCTAssertNil(videos.posters.object(forKey: self.artifactID as NSString)?.duration)
    }

    func testEvictedPosterResolvesMediaAgain() throws {
        let videos = self.cachedVideos(duration: 4)
        videos.posters.removeObject(forKey: self.artifactID as NSString)
        let requests = PosterLoadRequests()
        let window = try self.host(videos: videos, requests: requests)
        defer { self.close(window) }
        self.settle { requests.count == 1 }
        XCTAssertNil(videos.posters.object(forKey: self.artifactID as NSString))
    }
}
