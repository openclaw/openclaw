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
                """
                {"status":"ok","asset":{"assetId":"asset-1","width":1,"height":1,"mime":"image/jpeg","byteLength":\(wallpaperJPEG.count)},"preference":{"source":\(sourceJSON),"presentation":"faded","showOnNewSession":true,"showInSessions":false,"visibility":0.8}}
                """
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

    private func firePreferenceEvent(_ model: NodeAppModel, keys: [String]) async throws {
        let frame = try JSONDecoder().decode(
            EventFrame.self,
            from: Data(
                #"{"type":"event","event":"users.prefs.changed","payload":{"keys":[\#(wallpaperKeysJSON(keys))]}}"#
                    .utf8))
        await model.handleOperatorGatewayServerEvent(frame)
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
        #expect(model.chatWallpaper?.profileID == "alice")
        await model.operatorSession.disconnect()

        // Same Gateway, different profile with no saved image: the cleared
        // value must not fall back to alice's artwork.
        _ = try await self.connect(
            model, gatewayID: gatewayID, profileID: "bob",
            sourceJSON: #"{"kind":"none"}"#)
        try await self.firePreferenceEvent(model, keys: ["ui.background"])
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
        #expect(model.chatWallpaper == nil)
        await model.operatorSession.disconnect()
    }
}
