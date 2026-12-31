import Foundation
import OpenClawChatUI
import OpenClawProtocol
import os
import Testing
@testable import OpenClaw
@testable import OpenClawKit

/// Valid 1x1 JPEG so `UIImage(data:)` decodes in the presentation mapper.
private let wallpaperJPEG = Data(base64Encoded:
    "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+mKKKK/Kz/QA/9k=")!

private func wallpaperKeysJSON(_ keys: [String]) -> String {
    keys.map { "\"\($0)\"" }.joined(separator: ",")
}

/// The saved preference a fake Gateway reports. Mutable so a test can change
/// it mid-connection the way the Dashboard does live; `raw` replaces the whole
/// `users.background.get` reply when set.
private final class WallpaperSource: @unchecked Sendable {
    var json: String
    var raw: String?
    init(_ json: String) {
        self.json = json
    }
}

/// Holds one image read open so a test can change the preference while it is
/// in flight, then let it finish and prove the stale result is discarded.
private final class WallpaperReadGate: @unchecked Sendable {
    private struct State {
        var entered = false
        var enteredWaiters: [CheckedContinuation<Void, Never>] = []
        var released = false
        var releaseData: Data?
        var releaseContinuation: CheckedContinuation<Data?, Never>?
        var callCount = 0
    }

    private let lock = NSLock()
    private var state = State()

    /// Scoped access from synchronous code only: `lock()`/`unlock()` are
    /// unavailable in async contexts, so async callers go through this.
    private func withLock<T>(_ body: (inout State) -> T) -> T {
        self.lock.lock()
        defer { self.lock.unlock() }
        return body(&self.state)
    }

    var callCount: Int {
        self.withLock { $0.callCount }
    }

    func call() async -> Data? {
        let waiters = self.withLock { state -> [CheckedContinuation<Void, Never>] in
            state.callCount += 1
            state.entered = true
            let waiters = state.enteredWaiters
            state.enteredWaiters = []
            return waiters
        }
        waiters.forEach { $0.resume() }
        return await withCheckedContinuation { continuation in
            let parked = self.withLock { state -> Bool in
                if state.released { return false }
                state.releaseContinuation = continuation
                return true
            }
            if !parked {
                continuation.resume(returning: self.withLock { $0.releaseData })
            }
        }
    }

    func waitUntilEntered() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let parked = self.withLock { state -> Bool in
                if state.entered { return false }
                state.enteredWaiters.append(continuation)
                return true
            }
            if !parked { continuation.resume() }
        }
    }

    func release(_ data: Data?) {
        let parked = self.withLock { state -> CheckedContinuation<Data?, Never>? in
            state.released = true
            state.releaseData = data
            let parked = state.releaseContinuation
            state.releaseContinuation = nil
            return parked
        }
        parked?.resume(returning: data)
    }
}

@MainActor
struct ChatWallpaperSyncTests {
    /// Fake operator Gateway: identity via `users.self`, then the background
    /// snapshot (preference + asset; bytes arrive over the image mount, so the
    /// snapshot never carries them).
    private func connect(
        _ model: NodeAppModel,
        gatewayID: String,
        profileID: String,
        sourceJSON: String) async throws -> GatewayTestWebSocketTask
    {
        try await self.connect(model, gatewayID: gatewayID, profileID: profileID, source: WallpaperSource(sourceJSON))
    }

    private func connect(
        _ model: NodeAppModel,
        gatewayID: String,
        profileID: String,
        source: WallpaperSource) async throws -> GatewayTestWebSocketTask
    {
        let socket = GatewayTestWebSocketTask(sendHook: { socket, message, index in
            guard index > 0 else { return }
            let method = try #require(GatewayWebSocketTestSupport.requestMethod(from: message))
            let id = try #require(GatewayWebSocketTestSupport.requestID(from: message))
            let data: Data = switch message {
            case let .data(data): data
            case let .string(string): Data(string.utf8)
            @unknown default: throw URLError(.cannotParseResponse)
            }
            let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            let params = frame["params"] as? [String: Any]
            let payload = switch method {
            case "users.self":
                #"{"profile":{"id":"\#(profileID)"}}"#
            case "config.get":
                #"{"config":{"ui":{}}}"#
            case "users.prefs.get":
                ##"{"status":"ok","entries":{"ui.accent":"#445566"}}"##
            case "users.background.get":
                if let raw = source.raw {
                    raw
                } else {
                    """
                    {"status":"ok","asset":{"assetId":"asset-1","width":1,"height":1,"mime":"image/jpeg","byteLength":\(wallpaperJPEG.count)},"preference":{"source":\(source.json),"presentation":"faded","showOnNewSession":true,"showInSessions":false,"visibility":0.8}}
                    """
                }
            default:
                "{}"
            }
            socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id, payload: payload)))
        }, receiveHook: { socket, index in
            if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
            let id = try #require(socket.snapshotConnectRequestID())
            return .data(GatewayWebSocketTestSupport.connectOkData(
                id: id,
                methods: ["users.self", "config.get", "users.prefs.get", "users.background.get"],
                scopes: ["operator.read", "operator.write"]))
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = gatewayID
        try await model.operatorSession.connect(
            url: #require(URL(string: "ws://wallpaper-test.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: { socket })),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        // The direct-session connect skips the app connect flow that stamps the
        // profile; tests apply it the same way NodeAppModelInvokeTests does.
        model.apply(
            .connected(GatewaySessionInfo(hasAdminScope: true, profileID: profileID)),
            to: .operator,
            route: nil)
        return socket
    }

    /// Fires `users.prefs.changed` and returns the owned refresh task, so a
    /// test can hold a stale read open before awaiting its settlement.
    @discardableResult
    private func firePreferenceEvent(_ model: NodeAppModel, keys: [String]) async throws -> Task<Void, Never>? {
        let frame = try JSONDecoder().decode(
            EventFrame.self,
            from: Data(
                #"{"type":"event","event":"users.prefs.changed","payload":{"keys":[\#(wallpaperKeysJSON(keys))]}}"#
                    .utf8))
        await model.handleOperatorGatewayServerEvent(frame)
        return model.chatWallpaperRefreshTask
    }

    @Test func `wallpaper lands scoped and honors the placement toggles`() async throws {
        let model = NodeAppModel()
        model.connectedGatewayID = "manual|wallpaper-test.invalid|80"
        let imageFetchCalls = OSAllocatedUnfairLock(initialState: 0)
        model.chatWallpaperImageFetcher = { assetId in
            #expect(assetId == "asset-1")
            imageFetchCalls.withLock { $0 += 1 }
            return wallpaperJPEG
        }
        _ = try await self.connect(
            model,
            gatewayID: model.connectedGatewayID ?? "",
            profileID: "alice",
            sourceJSON: #"{"kind":"custom","assetId":"asset-1"}"#)

        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        let resolution = model.chatWallpaper
        #expect(resolution?.profileID == "alice")
        #expect(resolution?.gatewayID == "manual|wallpaper-test.invalid|80")
        #expect(resolution?.imageData == wallpaperJPEG)
        #expect(imageFetchCalls.withLock { $0 } == 1)
        // showOnNewSession true, showInSessions false: draft only.
        #expect(model.chatWallpaperPresentation(isNewChatDraft: true) != nil)
        #expect(model.chatWallpaperPresentation(isNewChatDraft: false) == nil)
        let wallpaper = try #require(model.chatWallpaperPresentation(isNewChatDraft: true))
        #expect(wallpaper.presentation == .faded)
        #expect(wallpaper.visibility == 0.8)
        await model.operatorSession.disconnect()
    }

    /// Fresh model with the bytes seam served in place of the image mount.
    private func makeModelWithServedBytes() -> NodeAppModel {
        let model = NodeAppModel()
        model.chatWallpaperImageFetcher = { _ in wallpaperJPEG }
        return model
    }

    @Test func `profile switch clears wallpaper before the next fetch`() async throws {
        let model = self.makeModelWithServedBytes()
        let gatewayID = "manual|wallpaper-scope-test.invalid|80"
        model.connectedGatewayID = gatewayID
        _ = try await self.connect(
            model, gatewayID: gatewayID, profileID: "alice",
            sourceJSON: #"{"kind":"custom","assetId":"asset-1"}"#)
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        #expect(model.chatWallpaper?.profileID == "alice")
        await model.operatorSession.disconnect()

        // Same Gateway, different profile with no saved image: the cleared
        // value must not fall back to alice's artwork.
        _ = try await self.connect(
            model, gatewayID: gatewayID, profileID: "bob",
            sourceJSON: #"{"kind":"none"}"#)
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        #expect(model.chatWallpaper == nil)
        #expect(model.chatWallpaperPresentation(isNewChatDraft: true) == nil)
        #expect(model.chatWallpaperPresentation(isNewChatDraft: false) == nil)
    }

    @Test func `removed image clears the wallpaper on the same scope`() async throws {
        let model = self.makeModelWithServedBytes()
        model.connectedGatewayID = "manual|wallpaper-remove-test.invalid|80"
        _ = try await self.connect(
            model,
            gatewayID: model.connectedGatewayID ?? "",
            profileID: "alice",
            sourceJSON: #"{"kind":"custom","assetId":"asset-1"}"#)
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        #expect(model.chatWallpaper != nil)
        await model.operatorSession.disconnect()

        // A removal leaves no preference on the same profile: the next sync
        // must clear the artwork instead of keeping the stale image.
        _ = try await self.connect(
            model,
            gatewayID: model.connectedGatewayID ?? "",
            profileID: "alice",
            sourceJSON: #"{"kind":"none"}"#)
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        #expect(model.chatWallpaper == nil)
        await model.operatorSession.disconnect()
    }

    @Test func `a superseded image read cannot undo a live change to none`() async throws {
        let model = NodeAppModel()
        let gatewayID = "manual|wallpaper-supersede-test.invalid|80"
        model.connectedGatewayID = gatewayID
        let source = WallpaperSource(#"{"kind":"custom","assetId":"asset-1"}"#)
        let gate = WallpaperReadGate()
        model.chatWallpaperImageFetcher = { _ in await gate.call() }
        _ = try await self.connect(model, gatewayID: gatewayID, profileID: "alice", source: source)

        let stale = try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await gate.waitUntilEntered()
        #expect(model.chatWallpaper == nil)

        source.json = #"{"kind":"none"}"#
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        #expect(model.chatWallpaper == nil)

        gate.release(wallpaperJPEG)
        await stale?.value
        #expect(model.chatWallpaper == nil)
        #expect(model.chatWallpaperPresentation(isNewChatDraft: true) == nil)
        #expect(gate.callCount == 1)
        await model.operatorSession.disconnect()
    }

    @Test func `a failed image read clears previously visible artwork`() async throws {
        let model = NodeAppModel()
        let gatewayID = "manual|wallpaper-read-fail-test.invalid|80"
        model.connectedGatewayID = gatewayID
        let source = WallpaperSource(#"{"kind":"custom","assetId":"asset-1"}"#)
        model.chatWallpaperImageFetcher = { assetId in assetId == "asset-1" ? wallpaperJPEG : nil }
        _ = try await self.connect(model, gatewayID: gatewayID, profileID: "alice", source: source)
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        #expect(model.chatWallpaper != nil)

        source.json = #"{"kind":"custom","assetId":"asset-2"}"#
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        #expect(model.chatWallpaper == nil)
        #expect(model.chatWallpaperPresentation(isNewChatDraft: true) == nil)
        await model.operatorSession.disconnect()
    }

    @Test func `an undecodable snapshot clears previously visible artwork`() async throws {
        let model = self.makeModelWithServedBytes()
        let gatewayID = "manual|wallpaper-snapshot-fail-test.invalid|80"
        model.connectedGatewayID = gatewayID
        let source = WallpaperSource(#"{"kind":"custom","assetId":"asset-1"}"#)
        _ = try await self.connect(model, gatewayID: gatewayID, profileID: "alice", source: source)
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        #expect(model.chatWallpaper != nil)

        source.raw = #"{"status":"conflict"}"#
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        #expect(model.chatWallpaper == nil)
        await model.operatorSession.disconnect()
    }

    @Test func `undecodable bytes are not cached so the same asset can retry`() async throws {
        let model = NodeAppModel()
        let gatewayID = "manual|wallpaper-undecodable-test.invalid|80"
        model.connectedGatewayID = gatewayID
        let source = WallpaperSource(#"{"kind":"custom","assetId":"asset-1"}"#)
        model.chatWallpaperImageFetcher = { _ in Data([0xFF, 0xD8, 0xFF, 0xE0]) }
        _ = try await self.connect(model, gatewayID: gatewayID, profileID: "alice", source: source)
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        #expect(model.chatWallpaper == nil)
        #expect(model.chatWallpaperPresentation(isNewChatDraft: true) == nil)

        model.chatWallpaperImageFetcher = { _ in wallpaperJPEG }
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        #expect(model.chatWallpaper != nil)
        await model.operatorSession.disconnect()
    }

    @Test func `a dropped operator connection retires artwork so a same-profile reconnect starts plain`() async throws {
        let model = self.makeModelWithServedBytes()
        let gatewayID = "manual|wallpaper-reconnect-test.invalid|80"
        model.connectedGatewayID = gatewayID
        let source = WallpaperSource(#"{"kind":"custom","assetId":"asset-1"}"#)
        _ = try await self.connect(model, gatewayID: gatewayID, profileID: "alice", source: source)
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        #expect(model.chatWallpaper != nil)

        model.apply(.dropped, to: .operator, route: nil)
        #expect(model.chatWallpaper == nil)
        #expect(model.chatWallpaperPresentation(isNewChatDraft: true) == nil)
        await model.operatorSession.disconnect()

        // Same Gateway, same profile: the retired resolution must not resurface
        // before a fresh refresh resolves the current preference.
        _ = try await self.connect(model, gatewayID: gatewayID, profileID: "alice", source: source)
        #expect(model.chatWallpaper == nil)
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
        await model.awaitProfileWallpaperRefresh()
        #expect(model.chatWallpaper != nil)
        await model.operatorSession.disconnect()
    }
}
