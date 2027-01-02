import Foundation
import OpenClawKit
import OpenClawProtocol
import os
import Testing
import UIKit
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@Suite("iOS managed media artifact loader")
struct IOSMediaArtifactLoaderTests {
    @Test(arguments: ["application/pdf", "text/csv", "application/zip", "text/html"])
    @MainActor func `downloads documents using the pinned authenticated bounded route`(mimeType: String) async throws {
        let tls = GatewayTLSParams(
            required: true, expectedFingerprint: "sha256:fixture", allowTOFU: false, storeKey: "fixture")
        let config = try Self.config(url: #require(URL(string: "wss://gateway.example/gw")), tls: tls)
        let loader = IOSMediaArtifactLoader(
            connectionProvider: {
                IOSMediaArtifactLoader.Connection(
                    config: config, gatewayID: config.effectiveStableID, customHeaders: ["X-Proxy-Token": "proxy"])
            },
            requestFactory: { receivedTLS, maximumBytes in
                #expect(receivedTLS == tls)
                #expect(maximumBytes == 100 * 1024 * 1024)
                return { request in
                    #expect(request.url?.absoluteString == "https://gateway.example/gw" + Self.ticketedPath)
                    #expect(request.value(forHTTPHeaderField: "Accept") == "*/*")
                    #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
                    #expect(request.value(forHTTPHeaderField: "X-Proxy-Token") == "proxy")
                    return try Self.response(for: request, mimeType: mimeType, data: Data("fixture".utf8))
                }
            })
        let loaded = try await loader.load(
            response: Self.downloadResult(mimeType: mimeType),
            kind: .file,
            expectedGatewayID: config.effectiveStableID)
        guard case let .data(file) = loaded else {
            Issue.record("Documents must be buffered for system file sharing, never streamed or rendered")
            return
        }
        #expect(file.data == Data("fixture".utf8))
        #expect(file.mimeType == mimeType)
    }

    @Test(arguments: [403, 404, 410])
    @MainActor func `does not export denied missing or expired documents`(statusCode: Int) async throws {
        let config = Self.config()
        let loader = IOSMediaArtifactLoader(
            connectionProvider: {
                IOSMediaArtifactLoader.Connection(
                    config: config, gatewayID: config.effectiveStableID, customHeaders: [:])
            },
            requestFactory: { _, _ in
                { request in
                    try Self.response(for: request, statusCode: statusCode, mimeType: "text/html", data: Data())
                }
            })
        await #expect(throws: IOSMediaArtifactLoader.LoadError.requestFailed(statusCode: statusCode)) {
            try await loader.load(
                response: Self.downloadResult(mimeType: "application/pdf"),
                kind: .file,
                expectedGatewayID: config.effectiveStableID)
        }
    }

    @Test(arguments: Self.gatewayRoutes)
    @MainActor func `loads ticketed image with proxy headers and without a gateway bearer`(
        route: (gateway: String, media: String)) async throws
    {
        let gatewayURL = try #require(URL(string: route.gateway))
        let config = Self.config(url: gatewayURL)
        let loader = IOSMediaArtifactLoader(
            connectionProvider: {
                IOSMediaArtifactLoader.Connection(
                    config: config,
                    gatewayID: config.effectiveStableID,
                    customHeaders: ["X-Proxy-Token": "proxy"])
            },
            requestFactory: { _, maximumBytes in
                #expect(maximumBytes == 12 * 1024 * 1024)
                return { request in
                    #expect(request.url?.absoluteString == route.media + Self.ticketedPath)
                    #expect(request.value(forHTTPHeaderField: "Accept") == "image/*")
                    #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
                    #expect(request.value(forHTTPHeaderField: "X-Proxy-Token") == "proxy")
                    return try Self.response(for: request, mimeType: "image/png", data: Data([1, 2, 3]))
                }
            })

        let loaded = try await loader.load(
            response: Self.downloadResult(mimeType: nil),
            kind: .image,
            expectedGatewayID: config.effectiveStableID)

        guard case let .data(media) = loaded else {
            Issue.record("image should be buffered")
            return
        }
        #expect(media.data == Data([1, 2, 3]))
        #expect(media.mimeType == "image/png")
    }

    @Test(arguments: Self.gatewayRoutes)
    @MainActor func `returns direct video stream when route needs no pinned session`(
        route: (gateway: String, media: String)) async throws
    {
        let config = try Self.config(url: #require(URL(string: route.gateway)))
        let loader = IOSMediaArtifactLoader(
            connectionProvider: {
                IOSMediaArtifactLoader.Connection(
                    config: config,
                    gatewayID: config.effectiveStableID,
                    customHeaders: [:])
            },
            requestFactory: { _, _ in
                Issue.record("direct video must not be downloaded")
                return { _ in throw CancellationError() }
            })

        let loaded = try await loader.load(
            response: Self.downloadResult(mimeType: "video/mp4", sizeBytes: 4096),
            kind: .video,
            expectedGatewayID: config.effectiveStableID)

        guard case let .stream(stream) = loaded else {
            Issue.record("video should use the ticketed stream URL")
            return
        }
        #expect(stream.url.absoluteString == route.media + Self.ticketedPath)
        #expect(stream.mimeType == "video/mp4")
        #expect(stream.sizeBytes == 4096)
    }

    @Test @MainActor func `buffers pinned video with the bounded TLS request`() async throws {
        let tls = GatewayTLSParams(
            required: true,
            expectedFingerprint: "sha256:fixture",
            allowTOFU: false,
            storeKey: "fixture")
        let config = try Self.config(
            url: #require(URL(string: "wss://gateway.example")),
            tls: tls)
        let loader = IOSMediaArtifactLoader(
            connectionProvider: {
                IOSMediaArtifactLoader.Connection(
                    config: config,
                    gatewayID: config.effectiveStableID,
                    customHeaders: [:])
            },
            requestFactory: { receivedTLS, maximumBytes in
                #expect(receivedTLS == tls)
                #expect(maximumBytes == 16 * 1024 * 1024)
                return { request in
                    #expect(request.value(forHTTPHeaderField: "Accept") == "video/*")
                    return try Self.response(for: request, mimeType: "video/mp4", data: Data([4, 5, 6]))
                }
            })

        let loaded = try await loader.load(
            response: Self.downloadResult(mimeType: "video/mp4"),
            kind: .video,
            expectedGatewayID: config.effectiveStableID)

        guard case let .data(media) = loaded else {
            Issue.record("pinned video should be downloaded before AVPlayer")
            return
        }
        #expect(media.data == Data([4, 5, 6]))
    }

    @Test @MainActor func `buffers video when optional summary MIME is absent`() async throws {
        let config = try Self.config(url: #require(URL(string: "wss://gateway.example")))
        let loader = IOSMediaArtifactLoader(
            connectionProvider: {
                IOSMediaArtifactLoader.Connection(
                    config: config,
                    gatewayID: config.effectiveStableID,
                    customHeaders: [:])
            },
            requestFactory: { _, maximumBytes in
                #expect(maximumBytes == 16 * 1024 * 1024)
                return { request in
                    try Self.response(for: request, mimeType: "video/mp4", data: Data([7, 8, 9]))
                }
            })

        let loaded = try await loader.load(
            response: Self.downloadResult(mimeType: nil),
            kind: .video,
            expectedGatewayID: config.effectiveStableID)

        guard case let .data(media) = loaded else {
            Issue.record("untyped video should use the validated download path")
            return
        }
        #expect(media.data == Data([7, 8, 9]))
        #expect(media.mimeType == "video/mp4")
    }

    @Test(arguments: Self.gatewayRoutes)
    @MainActor func `requests playback rendition for buffered audio`(
        route: (gateway: String, media: String)) async throws
    {
        let config = try Self.config(url: #require(URL(string: route.gateway)))
        let loader = IOSMediaArtifactLoader(
            connectionProvider: {
                IOSMediaArtifactLoader.Connection(
                    config: config,
                    gatewayID: config.effectiveStableID,
                    customHeaders: [:])
            },
            requestFactory: { _, _ in
                { request in
                    #expect(request.url?.absoluteString == route.media + Self.ticketedPath + "&playback=1")
                    #expect(request.value(forHTTPHeaderField: "Range") == nil)
                    return try Self.response(
                        for: request,
                        mimeType: "audio/mp4",
                        data: Data([10, 11, 12]))
                }
            })

        let loaded = try await loader.load(
            response: Self.downloadResult(mimeType: "audio/x-caf"),
            kind: .audio,
            playback: .transcode,
            expectedGatewayID: config.effectiveStableID)

        guard case let .data(media) = loaded else {
            Issue.record("audio rendition should be buffered")
            return
        }
        #expect(media.data == Data([10, 11, 12]))
        #expect(media.mimeType == "audio/mp4")
    }

    @Test @MainActor func `transcode playback bypasses inline bytes for ticketed rendition`() async throws {
        let config = try Self.config(url: #require(URL(string: "wss://gateway.example")))
        let loader = IOSMediaArtifactLoader(
            connectionProvider: {
                IOSMediaArtifactLoader.Connection(
                    config: config,
                    gatewayID: config.effectiveStableID,
                    customHeaders: [:])
            },
            requestFactory: { _, _ in
                { request in
                    #expect(request.url?.absoluteString == Self.ticketedPlaybackAbsoluteURL)
                    return try Self.response(
                        for: request,
                        mimeType: "audio/mp4",
                        data: Data([20, 21, 22]))
                }
            })

        let loaded = try await loader.load(
            response: Self.downloadResult(
                mimeType: "audio/x-caf",
                inlineData: Data([99, 98, 97])),
            kind: .audio,
            playback: .transcode,
            expectedGatewayID: config.effectiveStableID)

        guard case let .data(media) = loaded else {
            Issue.record("transcode playback should fetch the ticketed rendition")
            return
        }
        #expect(media.data == Data([20, 21, 22]))
        #expect(media.mimeType == "audio/mp4")
    }

    @Test @MainActor func `native playback retains inline byte fast path`() async throws {
        let config = Self.config()
        let loader = IOSMediaArtifactLoader(
            connectionProvider: {
                IOSMediaArtifactLoader.Connection(
                    config: config,
                    gatewayID: config.effectiveStableID,
                    customHeaders: [:])
            },
            requestFactory: { _, _ in
                Issue.record("native inline bytes must not reach the URL path")
                return { _ in throw CancellationError() }
            })

        let loaded = try await loader.load(
            response: Self.downloadResult(
                mimeType: "audio/mpeg",
                inlineData: Data([30, 31, 32])),
            kind: .audio,
            playback: .native,
            expectedGatewayID: config.effectiveStableID)

        guard case let .data(media) = loaded else {
            Issue.record("native playback should retain inline bytes")
            return
        }
        #expect(media.data == Data([30, 31, 32]))
        #expect(media.mimeType == "audio/mpeg")
    }

    @Test @MainActor func `returns preparing for a pending streamed video rendition`() async throws {
        let config = try Self.config(url: #require(URL(string: "wss://gateway.example")))
        let loader = IOSMediaArtifactLoader(
            connectionProvider: {
                IOSMediaArtifactLoader.Connection(
                    config: config,
                    gatewayID: config.effectiveStableID,
                    customHeaders: [:])
            },
            requestFactory: { _, _ in
                { request in
                    #expect(request.url?.absoluteString == Self.ticketedPlaybackAbsoluteURL)
                    #expect(request.value(forHTTPHeaderField: "Range") == "bytes=0-0")
                    return try Self.response(
                        for: request,
                        statusCode: 202,
                        mimeType: "application/json",
                        data: Data(#"{"status":"preparing"}"#.utf8))
                }
            })

        let loaded = try await loader.load(
            response: Self.downloadResult(mimeType: "video/x-matroska"),
            kind: .video,
            playback: .transcode,
            expectedGatewayID: config.effectiveStableID)

        guard case .preparing = loaded else {
            Issue.record("pending rendition should remain in preparing state")
            return
        }
    }

    @Test @MainActor func `rejects absolute and unticketed paths before fetching`() async {
        let config = Self.config()
        let loader = IOSMediaArtifactLoader(
            connectionProvider: {
                IOSMediaArtifactLoader.Connection(
                    config: config,
                    gatewayID: config.effectiveStableID,
                    customHeaders: [:])
            },
            requestFactory: { _, _ in
                Issue.record("invalid paths must not reach the network")
                return { _ in throw CancellationError() }
            })

        await #expect(throws: IOSMediaArtifactLoader.LoadError.invalidSource) {
            try await loader.load(
                response: Self.downloadResult(
                    mimeType: "image/png",
                    url: "https://example.com/image.png?mediaTicket=ticket"),
                kind: .image,
                expectedGatewayID: config.effectiveStableID)
        }
        await #expect(throws: IOSMediaArtifactLoader.LoadError.invalidSource) {
            try await loader.load(
                response: Self.downloadResult(
                    mimeType: "image/png",
                    url: "/api/chat/media/outgoing/main/id/full"),
                kind: .image,
                expectedGatewayID: config.effectiveStableID)
        }
    }

    @Test(arguments: ["image/webp", "image/jpeg", "application/octet-stream", "image/png"])
    @MainActor func `tile preview preserves ticketed rendition`(mimeType: String) async throws {
        let pixel = try #require(Data(base64Encoded: "UklGRiIAAABXRUJQVlA4TBUAAAAvAUAAEA8Q8x/zHwyFAAKgoInofzQA"))
        let expectedType = mimeType == "image/webp" ? "image/webp" : "image/jpeg"
        let bytes = try expectedType == "image/webp" ? pixel :
            #require(UIImage(data: pixel)?.jpegData(compressionQuality: 0.8))
        let config = try Self.config(url: #require(URL(string: "wss://gateway.example/mounted%20gateway")))
        let loader = IOSMediaArtifactLoader(connectionProvider: {
            .init(config: config, gatewayID: "test", customHeaders: ["X-Proxy-Token": "proxy"])
        }, requestFactory: { _, limit in
            #expect(limit == 96 * 1024)
            return { request in
                #expect(request.url?.absoluteString == "https://gateway.example/mounted%20gateway" +
                    "/api/chat/media/outgoing/agent%3Amain%3Amain/abc/thumbnail?mediaTicket=grant%2Fticket&width=480" ||
                    request.url?.absoluteString == "https://gateway.example/mounted%20gateway" +
                    "/api/chat/media/outgoing/agent%3Amain%3Amain/abc/thumbnail?mediaTicket=grant/ticket&width=480")
                #expect(request.value(forHTTPHeaderField: "X-Proxy-Token") == "proxy")
                return try Self.response(for: request, mimeType: mimeType, data: bytes)
            }
        })
        let item = ArtifactSummary(
            id: "abc",
            type: "image",
            title: "Tile",
            mimetype: "image/png",
            download: ["mode": AnyCodable("url")])
        let response = ArtifactsDownloadResult(
            artifact: item,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/abc/full?mediaTicket=grant%2Fticket")
        let media = try await loader.tileThumbnail(from: response, expectedGatewayID: "test")
        #expect(media.data == bytes)
        #expect(media.mimeType == expectedType)
        for url in ["https://external.test/full", "/api/chat/media/outgoing/main/abc/full", "/arbitrary/full"] {
            await #expect(throws: IOSMediaArtifactLoader.LoadError.invalidSource) {
                try await loader.tileThumbnail(from: .init(artifact: item, url: url), expectedGatewayID: "test")
            }
        }
    }

    @Test @MainActor func `tile preview rejects unreadable image`() async throws {
        let config = Self.config()
        let loader = IOSMediaArtifactLoader(connectionProvider: {
            .init(config: config, gatewayID: "test", customHeaders: [:])
        }, requestFactory: { _, _ in
            { request in try Self.response(for: request, mimeType: "image/webp", data: Data("not an image".utf8)) }
        })
        let response = ArtifactsDownloadResult(
            artifact: .init(
                id: "abc", type: "image", title: "Tile", mimetype: "image/png", download: ["mode": AnyCodable("url")]),
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/abc/full?mediaTicket=ticket")
        await #expect(throws: IOSMediaArtifactLoader.LoadError.unsupportedMediaType) {
            try await loader.tileThumbnail(from: response, expectedGatewayID: "test")
        }
    }

    @Test func `tile preview rejects inline originals and oversized renditions`() async throws {
        let loader = IOSMediaArtifactLoader(connectionProvider: { nil }, requestFactory: { _, _ in
            Issue.record("Inline preview must never request the original")
            return { _ in throw CancellationError() }
        })
        func inline(_ mime: String, _ bytes: Int) -> ArtifactsDownloadResult {
            .init(
                artifact: ArtifactSummary(
                    id: "a",
                    type: "image",
                    title: "Tile",
                    mimetype: mime,
                    download: ["mode": AnyCodable("bytes")]),
                encoding: "base64",
                data: Data(repeating: 1, count: bytes).base64EncodedString())
        }
        let webp = try await loader.tileThumbnail(from: inline("image/webp", 2), expectedGatewayID: "g")
        #expect(webp.data == Data([1, 1]))
        #expect(webp.mimeType == "image/webp")
        await #expect(throws: IOSMediaArtifactLoader.LoadError.invalidResponse) {
            try await loader.tileThumbnail(from: inline("image/png", 2), expectedGatewayID: "g")
        }
        await #expect(throws: IOSMediaArtifactLoader.LoadError.payloadTooLarge) {
            try await loader.tileThumbnail(from: inline("image/webp", 96 * 1024 + 1), expectedGatewayID: "g")
        }
    }

    private static let gatewayRoutes = [
        (gateway: "wss://gateway.example", media: "https://gateway.example"),
        (gateway: "wss://gateway.example/", media: "https://gateway.example"),
        (
            gateway: "wss://gateway.example:8443/tenant%20gateway/gw",
            media: "https://gateway.example:8443/tenant%20gateway/gw"),
        (
            gateway: "wss://gateway.example/tenant%2Fgateway//gw/",
            media: "https://gateway.example/tenant%2Fgateway//gw/"),
        (gateway: "wss://gateway.example/tenant%FFgateway/gw", media: "https://gateway.example/tenant%FFgateway/gw"),
    ]
    private static let ticketedPath =
        "/api/chat/media/outgoing/main/11111111-1111-4111-8111-111111111111/full?mediaTicket=ticket"
    private static let ticketedAbsoluteURL = "https://gateway.example\(ticketedPath)"
    private static let ticketedPlaybackAbsoluteURL = "\(ticketedAbsoluteURL)&playback=1"

    private static func downloadResult(
        mimeType: String?,
        sizeBytes: Int? = nil,
        inlineData: Data? = nil,
        url: String = ticketedPath) -> ArtifactsDownloadResult
    {
        ArtifactsDownloadResult(
            artifact: ArtifactSummary(
                id: "artifact",
                type: "media",
                title: "Attachment",
                mimetype: mimeType,
                sizebytes: sizeBytes,
                download: ["mode": AnyCodable("url")]),
            encoding: inlineData == nil ? nil : "base64",
            data: inlineData?.base64EncodedString(),
            url: url)
    }

    private static func response(
        for request: URLRequest,
        statusCode: Int = 200,
        mimeType: String,
        data: Data) throws -> (Data, URLResponse)
    {
        let responseURL = try #require(request.url)
        let response = try #require(HTTPURLResponse(
            url: responseURL,
            statusCode: statusCode,
            httpVersion: nil,
            headerFields: ["Content-Type": mimeType]))
        return (data, response)
    }

    @MainActor
    private final class SourceOwner {
        var count = 0
        var route: String?
        var config = IOSMediaArtifactLoaderTests.config()

        init(_ route: String) {
            self.route = route
        }

        func connection() -> IOSMediaArtifactLoader.Connection? {
            self.count += 1
            guard let route else { return nil }
            return IOSMediaArtifactLoader.Connection(config: self.config, gatewayID: route, customHeaders: [:])
        }
    }

    @Test @MainActor
    func `overlapping source reads share only a pending lookup for their own connection`() async {
        let first = SourceOwner("first")
        let second = SourceOwner("second")
        let a = IOSSourceConnectionReads { first.connection() }
        let b = IOSSourceConnectionReads { second.connection() }
        let requests = (0..<17).map { _ in
            (Task.immediate { @MainActor in await a.current() }, Task.immediate { @MainActor in await b.current() })
        }
        for (one, two) in requests {
            let lhs = await one.value
            let rhs = await two.value
            #expect(lhs?.gatewayID == "first")
            #expect(rhs?.gatewayID == "second")
        }
        #expect(first.count == 1)
        #expect(second.count == 1)
        let count = first.count
        first.route = nil
        let absent = await a.current()
        #expect(absent == nil)
        first.route = "changed"
        let replaced = await a.current()
        #expect(replaced?.gatewayID == "changed")
        #expect(first.count == count + 2)
    }

    @Test @MainActor
    func `pending source requests do not retain a revoked connection or cancel a sibling`() async {
        let owner = SourceOwner("original")
        let reads = IOSSourceConnectionReads { owner.connection() }
        let first = Task.immediate { @MainActor in await reads.current() }
        owner.route = nil
        let revoked = await first.value
        #expect(revoked == nil)
        owner.route = "restored"
        let leaving = Task.immediate { @MainActor in await reads.current() }
        let active = Task.immediate { @MainActor in await reads.current() }
        leaving.cancel()
        let current = await active.value
        _ = await leaving.value
        #expect(current?.gatewayID == "restored")
        #expect(owner.count == 2)
    }

    @Test(.timeLimit(.minutes(1))) @MainActor
    func `source request resumes after a shared read while the main actor stays busy`() async {
        let owner = SourceOwner("original")
        let reads = IOSSourceConnectionReads { owner.connection() }
        let finished = OSAllocatedUnfairLock(initialState: false)
        let request = Task.detached {
            let connection = await reads.current()
            finished.withLock { $0 = connection?.gatewayID == "original" }
        }
        while owner.count == 0 {
            await Task.yield()
        }
        let deadline = ContinuousClock.now + .seconds(5)
        while !finished.withLock({ $0 }), ContinuousClock.now < deadline {
            usleep(1000)
        }
        #expect(finished.withLock { $0 })
        await request.value
        #expect(owner.count == 1)
    }

    @Test(.timeLimit(.minutes(1))) @MainActor
    func `favicon previews stop on disconnect and resume only on the replacement route`() async throws {
        let url = try #require(URL(string: "wss://127.0.0.1:1"))
        let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).pngData { context in
            context.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
        }
        let iconRequests = OSAllocatedUnfairLock(initialState: [String]())
        let ingress = try GatewayIngressAuthorization(
            origin: CloudflareAccessOrigin(url),
            principal: nil,
            revision: 0,
            registrationID: UUID(),
            headers: { _ in [:] },
            isCurrent: { true },
            dashboardCookie: { _ in nil },
            checkResponse: { _ in },
            load: { request, _ in
                if let url = request.url, url.path.contains("project-icon") {
                    iconRequests.withLock { $0.append(url.path) }
                    guard url.query == "raster=1" else {
                        return try Self.response(for: request, mimeType: "image/svg+xml", data: Data("<svg/>".utf8))
                    }
                }
                return try Self.response(for: request, mimeType: "image/png", data: image)
            })
        let gateway = GatewayNodeSession()
        let owner = SourceOwner("original")
        let loader = IOSSourceResourceLoader(gateway: gateway, connectionProvider: { owner.connection() })
        func connect(_ id: String) async throws -> GatewayNodeSessionRoute {
            let socket = GatewayTestWebSocketSession(taskFactory: {
                GatewayTestWebSocketTask(sendHook: { task, message, index in
                    guard index > 0 else { return }
                    let request = try #require(GatewayWebSocketTestSupport.requestID(from: message))
                    let payload = #"{"runtimeConfig":{"gateway":{"controlUi":{"automaticallyFetchFavicons":true}}}}"#
                    task.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(
                        id: request,
                        payload: payload)))
                }, receiveHook: { task, index in
                    index == 0 ? .data(GatewayWebSocketTestSupport.connectChallengeData()) : .data(
                        GatewayWebSocketTestSupport.connectOkData(
                            id: task.snapshotConnectRequestID() ?? "connect", methods: ["config.get"]))
                })
            })
            var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
            options.allowStoredDeviceAuth = false
            options.deviceAuthGatewayID = id
            owner.route = id
            owner.config = GatewayConnectConfig(
                url: url,
                stableID: id,
                nodeOptions: options,
                ingressAuthorization: ingress)
            try await gateway.connect(
                url: url,
                credentials: .init(token: UUID().uuidString),
                connectOptions: options,
                sessionBox: WebSocketSessionBox(session: socket),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            return try #require(await gateway.currentRoute())
        }
        func loaded(_ route: GatewayNodeSessionRoute) async -> Int {
            await withTaskGroup(of: Bool.self) { tasks in
                for site in 1...17 {
                    tasks.addTask {
                        await loader.loadFavicon(host: "site\(site).example.com", ifCurrentRoute: route) != nil
                    }
                }
                var hits = 0
                for await success in tasks where success {
                    hits += 1
                }
                return hits
            }
        }

        let initial = try await connect("original")
        #expect(await loaded(initial) == 17)
        #expect(await loaded(initial) == 17)
        let icon = try #require(await loader.loadProjectIcon(id: "atlas", ifCurrentRoute: initial))
        #expect(await loader.loadProjectIcon(id: "atlas", ifCurrentRoute: initial) === icon)
        owner.route = nil
        #expect(await loader.loadProjectIcon(id: "atlas", ifCurrentRoute: initial) == nil)
        #expect(await loaded(initial) == 0)
        await gateway.disconnect()
        let replacement = try await connect("replacement")
        #expect(await loaded(initial) == 0)
        #expect(await loaded(replacement) == 17)
        #expect(await loader.loadProjectIcon(id: "atlas", ifCurrentRoute: initial) == nil)
        let fresh = try #require(await loader.loadProjectIcon(id: "atlas", ifCurrentRoute: replacement))
        #expect(fresh !== icon)
        #expect(iconRequests.withLock { $0 } == Array(repeating: "/__openclaw__/project-icon/atlas", count: 2))
        await gateway.disconnect()
    }

    fileprivate static func config(
        url: URL = URL(string: "ws://127.0.0.1:18789")!,
        tls: GatewayTLSParams? = nil) -> GatewayConnectConfig
    {
        GatewayConnectConfig(
            url: url,
            stableID: "manual|127.0.0.1|18789",
            tls: tls,
            token: nil,
            bootstrapToken: nil,
            password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "ios",
                clientMode: "node",
                clientDisplayName: "Phone"))
    }
}

@MainActor
final class TranscriptImageDownloadTests: XCTestCase {
    func testFileDownloadRevalidatesScopedBytesAndDoesNotExportDeniedCopy() async throws {
        let id = "artifact_managed_media_document"
        let config = IOSMediaArtifactLoaderTests.config()
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = OpenClawChatMediaCache(directoryURL: root)
        let gateway = try await self.downloadGateway(config: config, id: id, type: "media", mime: "application/pdf")
        let pdf = Data("%PDF-fixture".utf8)
        for status in [200, 304, 403] {
            let loader = IOSMediaArtifactLoader(connectionProvider: {
                .init(config: config, gatewayID: config.effectiveStableID, customHeaders: [:])
            }, requestFactory: { _, _ in
                { request in
                    XCTAssertEqual(request.value(forHTTPHeaderField: "If-None-Match"), status == 200 ? nil : "v1")
                    let http = try XCTUnwrap(HTTPURLResponse(
                        url: XCTUnwrap(request.url),
                        statusCode: status,
                        httpVersion: nil,
                        headerFields: [
                            "Content-Type": "application/pdf",
                            "ETag": "v1",
                        ]))
                    return (status == 200 ? pdf : Data(), http)
                }
            })
            let transport = IOSGatewayChatTransport(
                gateway: gateway,
                mediaArtifactLoader: loader,
                imageCacheProvider: { _ in (cache, config.effectiveStableID, "binding")
                })
            do {
                let result = try await transport.loadMediaArtifact(
                    sessionKey: "main",
                    artifactId: id,
                    kind: .file,
                    playback: nil)
                guard case let .data(file) = result else { return XCTFail("Expected downloaded PDF") }
                XCTAssertNotEqual(status, 403)
                XCTAssertEqual(file.data, pdf)
            } catch let error as IOSMediaArtifactLoader.LoadError {
                XCTAssertEqual(status, 403)
                XCTAssertEqual(error, .requestFailed(statusCode: 403))
            }
        }
        await gateway.disconnect()
        let stored = try await cache.byteCount()
        XCTAssertEqual(stored, Int64(pdf.count))
    }

    private func downloadGateway(
        config: GatewayConnectConfig,
        id: String,
        type: String,
        mime: String,
        gateway: GatewayNodeSession = GatewayNodeSession()) async throws -> GatewayNodeSession
    {
        let socket = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { socket, message, index in
                guard index > 0 else { return }
                let bytes: Data = switch message {
                case let .data(v): v
                case let .string(v): Data(v.utf8)
                @unknown default: throw URLError(.cannotParseResponse)
                }
                let frame = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
                XCTAssertEqual(frame["method"] as? String, "artifacts.download")
                let requestID = try XCTUnwrap(frame["id"] as? String)
                let payload: [String: Any] = [
                    "artifact": [
                        "id": id,
                        "type": type,
                        "title": "Attachment",
                        "mimeType": mime,
                        "download": ["mode": "url"],
                    ],
                    "url": "/api/chat/media/outgoing/main/11111111-1111-4111-8111-111111111111/full?mediaTicket=sample",
                ]
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "res", "id": requestID, "ok": true, "payload": payload,
                ])))
            }, receiveHook: { socket, index in
                index == 0 ? .data(GatewayWebSocketTestSupport.connectChallengeData()) : .data(
                    GatewayWebSocketTestSupport.connectOkData(
                        id: socket.snapshotConnectRequestID() ?? "connect",
                        methods: ["artifacts.download"]))
            })
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = config.effectiveStableID
        try await gateway.connect(
            url: config.url,
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: socket),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        return gateway
    }

    func testAlbumRevalidatesOncePerSuccessfulRouteAndDisplay() async throws {
        let id = "artifact_managed_image_cover"
        let config = IOSMediaArtifactLoaderTests.config()
        let gateway = try await self.downloadGateway(config: config, id: id, type: "image", mime: "image/png")
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = OpenClawChatMediaCache(directoryURL: root)
        let key = OpenClawChatMediaCacheKey(
            gatewayID: config.effectiveStableID,
            credentialBinding: "binding",
            sessionKey: "main",
            agentID: nil,
            artifactID: id,
            variant: .thumbnail)
        let pixels = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 3)).pngData { _ in }
        try await cache.storeMedia(.init(data: pixels, mimeType: "image/png", etag: "v1"), for: key)
        var gets = 0
        let nextStatus: @MainActor @Sendable () -> Int = {
            gets += 1
            return gets == 1 ? 503 : 304
        }
        func transport(_ config: GatewayConnectConfig) -> IOSGatewayChatTransport {
            let loader = IOSMediaArtifactLoader(connectionProvider: {
                .init(config: config, gatewayID: config.effectiveStableID, customHeaders: [:])
            }, requestFactory: { _, _ in
                { request in
                    XCTAssertEqual(request.value(forHTTPHeaderField: "If-None-Match"), "v1")
                    let status = await nextStatus()
                    let response = try XCTUnwrap(HTTPURLResponse(
                        url: XCTUnwrap(request.url),
                        statusCode: status,
                        httpVersion: nil,
                        headerFields: nil))
                    return (Data(), response)
                }
            })
            return IOSGatewayChatTransport(
                gateway: gateway,
                mediaArtifactLoader: loader,
                imageCacheProvider: { _ in (cache, config.effectiveStableID, "binding") })
        }
        let visit = OpenClawChatImageVisit()
        func display(_ transport: IOSGatewayChatTransport, _ visit: OpenClawChatImageVisit) async {
            await visit.display {
                await transport.displayImage(sessionKey: "main", artifactID: id, variant: .thumbnail) { _ in }
            }
        }
        let original = transport(config)
        await display(original, visit)
        XCTAssertEqual(gets, 1)
        await display(original, visit)
        XCTAssertEqual(gets, 2, "Displaying cached pixels after a failure is not a successful validation")
        await display(original, visit)
        XCTAssertEqual(gets, 2, "Health confirmation must not refetch an already validated cover")
        await gateway.disconnect()
        let nextConfig = try IOSMediaArtifactLoaderTests.config(url: XCTUnwrap(URL(string: "ws://127.0.0.1:18790")))
        _ = try await self.downloadGateway(
            config: nextConfig,
            id: id,
            type: "image",
            mime: "image/png",
            gateway: gateway)
        let reconnected = transport(nextConfig)
        await display(reconnected, visit)
        XCTAssertEqual(gets, 3, "The same visible cover must validate on a replacement route")
        await display(reconnected, OpenClawChatImageVisit())
        XCTAssertEqual(gets, 4, "A later display must validate even on the same route")
        await gateway.disconnect()
    }

    func testInvalidImageRefreshPreservesDiskVariantsAndValidator() async throws {
        let id = "artifact_managed_image_document"
        let config = IOSMediaArtifactLoaderTests.config()
        let gateway = try await self.downloadGateway(config: config, id: id, type: "image", mime: "image/png")
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = OpenClawChatMediaCache(directoryURL: root)
        let good = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 3)).pngData { _ in }
        let bad = Data([0, 1, 2])
        func key(_ variant: OpenClawChatImageVariant) -> OpenClawChatMediaCacheKey {
            .init(
                gatewayID: config.effectiveStableID,
                credentialBinding: "binding",
                sessionKey: "main",
                agentID: nil,
                artifactID: id,
                variant: variant)
        }
        for variant in [OpenClawChatImageVariant.original, .thumbnail] {
            try await cache.storeMedia(.init(data: good, mimeType: "image/png", etag: "v1"), for: key(variant))
        }
        let loader = IOSMediaArtifactLoader(connectionProvider: {
            .init(config: config, gatewayID: config.effectiveStableID, customHeaders: [:])
        }, requestFactory: { _, _ in
            { request in
                XCTAssertEqual(request.value(forHTTPHeaderField: "If-None-Match"), "v1")
                let http = try XCTUnwrap(HTTPURLResponse(
                    url: XCTUnwrap(request.url),
                    statusCode: 200,
                    httpVersion: nil,
                    headerFields: ["Content-Type": "image/png", "ETag": "v2"]))
                return (bad, http)
            }
        })
        let transport = IOSGatewayChatTransport(
            gateway: gateway,
            mediaArtifactLoader: loader,
            imageCacheProvider: { _ in (cache, config.effectiveStableID, "binding") })
        var photos = 0
        await transport.displayImage(sessionKey: "main", artifactID: id, variant: .original) { update in
            if case .image = update { photos += 1 }
        }
        await gateway.disconnect()
        XCTAssertEqual(photos, 1, "Only valid pixels should be delivered")
        let reopened = OpenClawChatMediaCache(directoryURL: root)
        for variant in [OpenClawChatImageVariant.original, .thumbnail] {
            let saved = try await reopened.cachedMedia(key(variant))
            XCTAssertEqual(saved?.data, good, "Retain valid bytes offline")
            XCTAssertEqual(saved?.etag, "v1", "Do not validate corrupt bytes on the next reopen")
        }
    }

    func testOriginalRevalidationUsesItsOwnValidator() async throws {
        let config = IOSMediaArtifactLoaderTests.config()
        let result = ArtifactsDownloadResult(
            artifact: ArtifactSummary(
                id: "id",
                type: "image",
                title: "Photo",
                mimetype: "image/png",
                download: ["mode": AnyCodable("url")]),
            url: "/api/chat/media/outgoing/main/id/full?mediaTicket=sample")
        let loader = IOSMediaArtifactLoader(connectionProvider: {
            .init(config: config, gatewayID: "test", customHeaders: [:])
        }, requestFactory: { _, _ in
            { request in
                let current = "\"b\""
                let match = request.value(forHTTPHeaderField: "If-None-Match") == current
                let url = try XCTUnwrap(request.url)
                let response = try XCTUnwrap(HTTPURLResponse(
                    url: url,
                    statusCode: match ? 304 : 200,
                    httpVersion: nil,
                    headerFields: ["Content-Type": "image/png", "ETag": current]))
                return (match ? Data() : Data([2]), response)
            }
        })
        let (media, variant) = try await loader.imageRepresentation(
            result,
            variant: .original,
            cachedVariant: .original,
            etag: "\"a\"",
            gatewayID: "test")
        XCTAssertTrue(variant == .original && media.data == Data([2]) && media.etag == "\"b\"")
        do {
            _ = try await loader.imageRepresentation(
                result,
                variant: .original,
                cachedVariant: .original,
                etag: media.etag,
                gatewayID: "test")
            XCTFail("Expected an unchanged representation")
        } catch let error as IOSMediaArtifactLoader.LoadError {
            XCTAssertEqual(error, .requestFailed(statusCode: 304))
        }
        let (separate, _) = try await loader.imageRepresentation(
            result,
            variant: .original,
            cachedVariant: .thumbnail,
            etag: media.etag,
            gatewayID: "test")
        XCTAssertTrue(separate.data == media.data)
    }

    func testPreviewAndMissingRenditionUseTheExpectedRepresentation() async throws {
        let config = IOSMediaArtifactLoaderTests.config()
        let response = ArtifactsDownloadResult(
            artifact: ArtifactSummary(
                id: "image",
                type: "image",
                title: "Report",
                mimetype: "image/png",
                download: ["mode": AnyCodable("url")]),
            url: "/api/chat/media/outgoing/main/image/full?mediaTicket=ticket")
        for status in [200, 404, 403] {
            let loader = IOSMediaArtifactLoader(connectionProvider: {
                .init(config: config, gatewayID: "test", customHeaders: [:])
            }, requestFactory: { _, limit in
                { request in
                    let url = try XCTUnwrap(request.url)
                    let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
                    XCTAssertTrue(query.contains(URLQueryItem(name: "mediaTicket", value: "ticket")))
                    let thumbnail = url.lastPathComponent == "thumbnail"
                    if thumbnail {
                        XCTAssertTrue(query.contains(URLQueryItem(name: "width", value: "960")))
                        XCTAssertEqual(limit, 256 * 1024)
                    } else {
                        XCTAssertEqual(status, 404)
                        XCTAssertEqual(url.lastPathComponent, "full")
                    }
                    let http = try XCTUnwrap(HTTPURLResponse(
                        url: url,
                        statusCode: thumbnail ? status : 200,
                        httpVersion: nil,
                        headerFields: ["Content-Type": thumbnail ? "image/jpeg" : "image/png"]))
                    return (Data([thumbnail ? 1 : 2]), http)
                }
            })
            do {
                let loaded = try await loader.transcriptImage(from: response, expectedGatewayID: "test")
                guard case let .data(media) = loaded else { return XCTFail("Expected image bytes") }
                XCTAssertNotEqual(status, 403)
                XCTAssertEqual(media.data, Data([status == 200 ? 1 : 2]))
                XCTAssertEqual(media.mimeType, status == 200 ? "image/jpeg" : "image/png")
            } catch IOSMediaArtifactLoader.LoadError.requestFailed(statusCode: 403) {
                XCTAssertEqual(status, 403)
            }
        }
    }
}
