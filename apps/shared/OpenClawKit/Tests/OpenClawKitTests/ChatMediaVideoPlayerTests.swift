import AVFoundation
import Foundation
import Observation
import Testing
@testable import OpenClawChatUI
#if os(macOS)
import AppKit
import SwiftUI
#endif

@MainActor @Observable
private final class VideoPlaybackPermission {
    var allowed = true
}

@MainActor
@Suite("Native video playback intent")
struct ChatMediaVideoPlayerTests {
    #if os(macOS)
    @Test func `first video attachment renders a native player`() async {
        await #expect(processExitsWith: .success) {
            try await ChatMediaVideoPlayerTests().renderFirstAttachment()
        }
    }

    private func renderFirstAttachment() async throws {
        _ = NSApplication.shared
        let url = try self.silentClip(duration: 1)
        defer { try? FileManager.default.removeItem(at: url) }
        let host = NSHostingView(rootView: ChatMediaVideoAttachment(
            artifactId: "clip", label: "Recording", width: 320, height: 180,
            resolverReady: true, playbackAllowed: { true }, load: { _ in .stream(.init(url: url)) }))
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 320, height: 180),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false)
        window.contentView = host
        window.orderFront(nil)
        defer { window.orderOut(nil) }
        func containsPlayer(_ view: NSView) -> Bool {
            // Casting to AVPlayerView would realize the class before the first render.
            var viewClass: AnyClass? = type(of: view)
            while let current = viewClass {
                if NSStringFromClass(current) == "AVPlayerView" { return true }
                viewClass = class_getSuperclass(current)
            }
            return view.subviews.contains { containsPlayer($0) }
        }
        try await self.waitUntil {
            host.layoutSubtreeIfNeeded()
            return containsPlayer(host)
        }
    }
    #endif

    @Test func `native pause supersedes a pending audio load without waiting for status polling`() async throws {
        let url = try self.silentClip(duration: 2)
        defer { try? FileManager.default.removeItem(at: url) }
        let coordinator = ChatMediaPlaybackCoordinator()
        let video = try await ChatMediaVideoPlayer(
            loaded: .stream(OpenClawChatMediaStream(url: url)),
            title: "Silent test clip",
            playbackAllowed: { true },
            playbackCoordinator: coordinator)
        defer { video.cleanup() }
        video.play()
        try await self.waitUntil { video.player.timeControlStatus == .playing }
        let audioIntent = coordinator.claimPlaybackIntent()

        // AVKit changes the underlying player directly, not video.pause().
        video.player.pause()

        #expect(!coordinator.isCurrentIntent(audioIntent))
        #expect(coordinator.isActive(video))
    }

    @Test func `native play supersedes a pending audio load while video still owns playback`() async throws {
        let url = try self.silentClip(duration: 2)
        defer { try? FileManager.default.removeItem(at: url) }
        let coordinator = ChatMediaPlaybackCoordinator()
        let video = try await ChatMediaVideoPlayer(
            loaded: .stream(OpenClawChatMediaStream(url: url)),
            title: "Silent test clip",
            playbackAllowed: { true },
            playbackCoordinator: coordinator)
        defer { video.cleanup() }
        video.play()
        video.player.pause()
        let audioIntent = coordinator.claimPlaybackIntent()

        video.player.play()

        #expect(!coordinator.isCurrentIntent(audioIntent))
        #expect(coordinator.isActive(video))
    }

    @Test func `waiting for a video item does not count as a pause action`() async throws {
        let url = try self.silentClip(duration: 2)
        defer { try? FileManager.default.removeItem(at: url) }
        let coordinator = ChatMediaPlaybackCoordinator()
        let video = try await ChatMediaVideoPlayer(
            loaded: .stream(OpenClawChatMediaStream(url: url)),
            title: "Silent test clip",
            playbackAllowed: { true },
            playbackCoordinator: coordinator)
        defer { video.cleanup() }
        video.player.replaceCurrentItem(with: nil)
        video.play()
        let audioIntent = coordinator.claimPlaybackIntent()

        #expect(video.player.timeControlStatus == .waitingToPlayAtSpecifiedRate)
        #expect(video.player.reasonForWaitingToPlay == .noItemToPlay)
        #expect(coordinator.isCurrentIntent(audioIntent))
    }

    @Test func `natural completion does not supersede a pending audio load`() async throws {
        let url = try self.silentClip(duration: 0.3)
        defer { try? FileManager.default.removeItem(at: url) }
        let coordinator = ChatMediaPlaybackCoordinator()
        let video = try await ChatMediaVideoPlayer(
            loaded: .stream(OpenClawChatMediaStream(url: url)),
            title: "Silent test clip",
            playbackAllowed: { true },
            playbackCoordinator: coordinator)
        defer { video.cleanup() }
        video.play()
        try await self.waitUntil { video.player.timeControlStatus == .playing }
        let audioIntent = coordinator.claimPlaybackIntent()

        try await self.waitUntil { video.player.rate == 0 && !coordinator.isActive(video) }

        #expect(coordinator.isCurrentIntent(audioIntent))
    }

    @Test func `paused video waits for permission changes`() async throws {
        let permission = VideoPlaybackPermission()
        let url = try self.silentClip(duration: 5)
        defer { try? FileManager.default.removeItem(at: url) }
        let coordinator = ChatMediaPlaybackCoordinator()
        var permissionChecks = 0
        let video = ChatMediaVideoPlayer(url: url, title: "Clip", playbackAllowed: {
            permissionChecks += 1
            return permission.allowed
        }, playbackCoordinator: coordinator)
        defer { video.cleanup() }
        video.play()
        try await self.waitUntil { video.player.timeControlStatus == .playing }
        video.player.pause()
        try await self.waitUntil { !video.isPlaying && coordinator.isActive(video) }
        // Let queued AVPlayer pause callbacks drain, then require a quiet interval.
        // A recurring permission poll cannot settle for the full 650 milliseconds.
        var checksAfterPause = permissionChecks
        var quietSince = ContinuousClock.now
        try await self.waitUntil {
            if permissionChecks != checksAfterPause {
                checksAfterPause = permissionChecks
                quietSince = .now
            }
            return quietSince.duration(to: .now) >= .milliseconds(650)
        }

        permission.allowed = false
        try await self.waitUntil { video.isPlaybackBlocked && !coordinator.isActive(video) }
    }

    private func silentClip(duration: Double) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).caf")
        let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 8000, channels: 1))
        let frames = AVAudioFrameCount(duration * format.sampleRate)
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
        buffer.frameLength = frames
        let samples = try #require(buffer.floatChannelData)
        samples[0].initialize(repeating: 0, count: Int(frames))
        let file = try AVAudioFile(forWriting: url, settings: format.settings)
        try file.write(from: buffer)
        return url
    }

    private func waitUntil(
        _ condition: () -> Bool,
        sourceLocation: SourceLocation = #_sourceLocation) async throws
    {
        let deadline = ContinuousClock.now + .seconds(5)
        while !condition(), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        try #require(condition(), sourceLocation: sourceLocation)
    }
}
