import AVFAudio
import Foundation
import Network
import Observation
import OpenClawProtocol
import Synchronization
import Testing
import XCTest
@testable import OpenClawWatchApp

@MainActor
struct WatchRealtimeMediaTests {
    @Test func `voice avatar only belongs to the selected agent`() throws {
        let identity = AgentIdentityResult(agentid: "studio", avatar: "data:image/png;base64,abc", emoji: "🤖")
        #expect(WatchVoiceAvatar(identity: identity, agentID: "other") == nil)
        let avatar = try #require(WatchVoiceAvatar(identity: identity, agentID: "studio"))
        #expect(avatar.imageSource == identity.avatar)
        #expect(avatar.text == "🤖")
        let emoji = AgentIdentityResult(agentid: "studio", avatar: "🦞")
        #expect(WatchVoiceAvatar(identity: emoji, agentID: "studio")?.text == "🦞")
        let missing = AgentIdentityResult(agentid: "studio", avatar: "/local/unknown")
        #expect(WatchVoiceAvatar(identity: missing, agentID: "studio") == nil)
    }

    @Test(arguments: ["failed", "incomplete", nil] as [String?])
    func `response and generic voice errors leave the session reusable`(status: String?) throws {
        var events = WatchRealtimeCallController.TalkEvents()
        _ = try events.accept(Self.talkFrame("session.ready", seq: 1))
        var payload: [String: Any] = ["message": "The audio could not be transcribed."]
        if let status { payload["status"] = status }
        _ = try events.accept(Self.talkFrame("session.error", seq: 2, payload: payload, final: true))
        #expect(events.controlReady)
        #expect(events.errorText == "The audio could not be transcribed.")

        _ = try events.accept(Self.talkFrame("turn.ended", seq: 3, final: true))
        _ = try events.accept(Self.talkFrame("session.ready", seq: 4))
        #expect(events.errorText == "The audio could not be transcribed.")
        _ = try events.accept(Self.talkFrame("turn.started", seq: 2))
        _ = try events.accept(Self.talkFrame("session.error", seq: 1, payload: ["message": "Stale error"]))
        #expect(events.errorText == "The audio could not be transcribed.")

        _ = try events.accept(Self.talkFrame("turn.started", seq: 5))
        #expect(events.errorText == nil)
        _ = try events.accept(Self.talkFrame(
            "transcript.done", seq: 6, payload: ["text": "Please try again"], final: true))
        #expect(events.latestUserTranscript == "Please try again")
        _ = try events.accept(Self.talkFrame(
            "output.text.done", seq: 7, payload: ["text": "I can hear you."], final: true))
        #expect(events.latestAssistantTranscript == "I can hear you.")
        #expect(events.controlReady)
    }

    @Test(arguments: [false, true])
    func `voice notices bound supplied text and provide a missing-message fallback`(missingMessage: Bool) throws {
        var events = WatchRealtimeCallController.TalkEvents()
        let message = "  e\u{301} " + String(repeating: "🦞", count: 600)
        let payload: [String: Any] = missingMessage ? ["status": "failed"] : ["message": message]
        _ = try events.accept(Self.talkFrame("session.error", seq: 1, payload: payload, final: true))
        let notice = try #require(events.errorText)
        if missingMessage {
            #expect(!notice.isEmpty)
        } else {
            #expect(notice.utf8.elementsEqual(String(message.prefix(500)).utf8))
        }
        #expect(notice.count <= 500)
        _ = try events.accept(Self.talkFrame("session.ready", seq: 2))
        #expect(events.errorText == nil)
    }

    @Test func `voice closure stays terminal and malformed envelopes fail decoding`() throws {
        var events = WatchRealtimeCallController.TalkEvents()
        _ = try events.accept(Self.talkFrame("session.ready", seq: 2))
        _ = try events.accept(Self.talkFrame("session.closed", seq: 1))
        do {
            _ = try events.accept(Self.talkFrame("session.closed", seq: 3))
            Issue.record("A current session.closed event did not terminate the voice session")
        } catch let failure as WatchRealtimeMediaFailure {
            #expect(failure.kind == .sessionEnded)
        }

        let malformed = try JSONDecoder().decode(
            EventFrame.self,
            from: Data(#"{"type":"event","event":"talk.event","payload":{"talkEvent":{"type":"session.error"}}}"#.utf8))
        do {
            _ = try events.accept(malformed)
            Issue.record("Malformed Talk event bypassed decoding")
        } catch is DecodingError {}
    }

    @Test func `only matching final task results celebrate`() throws {
        var events = WatchRealtimeCallController.TalkEvents()
        let success = ["result": ["text": "Done"]]
        _ = try events.accept(Self.talkFrame("tool.call", seq: 1, callID: "one"))
        _ = try events.accept(Self.talkFrame("tool.call", seq: 2, callID: "two"))
        _ = try events.accept(Self.talkFrame("tool.result", seq: 3, payload: success, final: true, callID: "one"))
        #expect(events.isWorking)
        #expect(!events.didJustCompleteTask)
        _ = try events.accept(Self.talkFrame("tool.result", seq: 4, payload: success, callID: "two"))
        #expect(events.isWorking)
        _ = try events.accept(Self.talkFrame("tool.result", seq: 5, payload: success, final: true, callID: "two"))
        #expect(!events.isWorking)
        #expect(events.didJustCompleteTask)
        _ = try events.accept(Self.talkFrame("turn.started", seq: 6))
        #expect(!events.didJustCompleteTask)
        _ = try events.accept(Self.talkFrame("tool.call", seq: 7, callID: "three"))
        events.cancelTool("three")
        _ = try events.accept(Self.talkFrame("tool.result", seq: 8, payload: success, final: true, callID: "three"))
        #expect(!events.isWorking)
        #expect(!events.didJustCompleteTask)
        _ = try events.accept(Self.talkFrame("tool.call", seq: 9, callID: "four"))
        _ = try events.accept(Self.talkFrame(
            "tool.result", seq: 10, payload: ["result": ["error": "failed"]], final: true, callID: "four"))
        #expect(!events.isWorking)
        #expect(!events.didJustCompleteTask)
        _ = try events.accept(Self.talkFrame("tool.call", seq: 11, callID: "five"))
        _ = try events.accept(Self.talkFrame("turn.cancelled", seq: 12))
        _ = try events.accept(Self.talkFrame("tool.progress", seq: 13, callID: "five"))
        _ = try events.accept(Self.talkFrame("tool.result", seq: 14, payload: success, final: true, callID: "five"))
        #expect(!events.isWorking)
        #expect(!events.didJustCompleteTask)
        _ = try events.accept(Self.talkFrame("tool.call", seq: 15, callID: "six"))
        _ = try events.accept(Self.talkFrame("tool.error", seq: 16, callID: "six"))
        #expect(!events.isWorking)
        #expect(!events.didJustCompleteTask)
    }

    @Test
    func `direct consult only celebrates confirmed success`() throws {
        var events = WatchRealtimeCallController.TalkEvents()
        _ = try events.accept(Self.talkFrame("tool.call", seq: 1, callID: "a"))
        _ = try events.accept(Self.talkFrame(
            "tool.result", seq: 2, payload: ["result": ["ok": true]], final: true, callID: "a"))
        #expect(events.didJustCompleteTask)
        #expect(!events.isWorking)
        _ = try events.accept(Self.talkFrame("tool.call", seq: 3, callID: "b"))
        _ = try events.accept(Self.talkFrame(
            "tool.error", seq: 4, payload: ["cancelled": true], final: true, callID: "b"))
        #expect(!events.didJustCompleteTask)
        #expect(events.errorText == nil)
    }

    @Test
    func `a failed concurrent task prevents celebration`() throws {
        var events = WatchRealtimeCallController.TalkEvents()
        _ = try events.accept(Self.talkFrame("tool.call", seq: 1, callID: "a"))
        _ = try events.accept(Self.talkFrame("tool.call", seq: 2, callID: "b"))
        _ = try events.accept(Self.talkFrame("tool.error", seq: 3, final: true, callID: "a"))
        #expect(events.errorText != nil)
        #expect(events.isWorking)
        _ = try events.accept(Self.talkFrame(
            "tool.result", seq: 4, payload: ["result": ["text": "Done"]], final: true, callID: "b"))
        #expect(!events.isWorking)
        #expect(!events.didJustCompleteTask)
    }

    private static func talkFrame(
        _ type: String,
        seq: Int,
        payload: [String: Any] = [:],
        final: Bool = false,
        callID: String? = nil) throws -> EventFrame
    {
        let frame: [String: Any] = [
            "type": "event",
            "event": "talk.event",
            "payload": [
                "voiceSessionId": "watch-voice-test",
                "talkEvent": [
                    "id": "event-\(seq)", "type": type, "sessionId": "watch-voice-test", "turnId": "turn-1",
                    "seq": seq, "timestamp": "2026-09-04T00:00:00Z", "mode": "realtime", "transport": "webrtc",
                    "brain": "agent-consult", "payload": payload, "final": final,
                    "callId": callID as Any,
                ],
            ],
        ]
        return try JSONDecoder().decode(EventFrame.self, from: JSONSerialization.data(withJSONObject: frame))
    }

    @Test func `invalidated call admission ends before microphone and network startup`() async throws {
        let controller = WatchRealtimeCallController()
        let connection = try WatchVoiceConnection(
            gatewayID: "watch-voice-test",
            websocketURLs: [#require(URL(string: "wss://gateway.invalid"))],
            setupSentAtMs: nil)
        let current = Mutex(true)
        controller.start(connection: connection, isCurrent: { current.withLock { $0 } })
        current.withLock { $0 = false }
        let changed = XCTestExpectation(description: "The queued call notices revoked admission")
        withObservationTracking {
            _ = controller.state
        } onChange: {
            changed.fulfill()
        }

        let result = await XCTWaiter.fulfillment(of: [changed], timeout: 3)
        #expect(result == .completed)
        #expect(controller.state == .failed)
        #expect(controller.errorText != nil)
        await controller.end().value
        #expect(controller.state == .idle)
    }

    @Test(arguments: [false, true])
    func `background startup cancellation keeps its reason without clearing a replacement error`(
        rejectReplacement: Bool) async throws
    {
        let controller = WatchRealtimeCallController()
        let connection = try WatchVoiceConnection(
            gatewayID: "watch-voice-test",
            websocketURLs: [#require(URL(string: "wss://gateway.invalid"))],
            setupSentAtMs: nil)
        controller.start(connection: connection, isCurrent: { true })
        controller.setMuted(true)
        let stopped = try #require(controller.sceneDidEnterBackground())
        #expect(controller.state == .stopping)
        #expect(controller.isMuted == false)
        #expect(controller.errorText?.isEmpty == false)
        if rejectReplacement {
            controller.start(connection: connection, isCurrent: { false })
            #expect(controller.state == .failed)
        }
        let visibleReason = controller.errorText

        await stopped.value
        #expect(controller.state == (rejectReplacement ? .failed : .idle))
        #expect(controller.errorText == visibleReason)
        await controller.end().value
        #expect(controller.state == .idle)
        #expect(controller.errorText == nil)
    }

    @Test func `voice relay failures project only the approved localized guidance`() throws {
        let cases: [(WatchVoiceRelay.ErrorReason?, String?)] = [
            (
                .authentication,
                String(
                    localized:
                    "Check the provider credentials.")),
            (
                .configuration,
                String(
                    localized:
                    "Check provider and model settings.")),
            (
                .rateLimitOrBilling,
                String(localized: "Can't start now. Try again later.")),
            (.unavailable, String(localized: "Provider unavailable. Try again later.")),
            (nil, nil),
        ]
        for (reason, notice) in cases {
            #expect(WatchRealtimeCallController.relayFailureNotice(reason) == notice)
        }
    }

    @Test func `pre-offer Opus leaves offer creation usable`() async throws {
        let eventCount = Mutex(0)
        let transport = WatchRealtimeTransport { _ in eventCount.withLock { $0 += 1 } }
        // Audio is active before signaling; muted capture still produces Opus frames.
        transport.sendOpus(Data([0xF8, 0xFF, 0xFE]), timestamp: 0)
        do {
            let offer = try await transport.makeOffer()
            #expect(offer.hasPrefix("v=0\r\n"))
            #expect(offer.contains("\r\nm=audio "))
        } catch {
            await transport.stop()
            throw error
        }
        await transport.stop()
        #expect(eventCount.withLock { $0 } == 0)
    }

    @Test func `cancelled and stopped transports cannot begin a network session`() async throws {
        let eventCount = Mutex(0)
        let transport = WatchRealtimeTransport { _ in eventCount.withLock { $0 += 1 } }
        let (gate, continuation) = AsyncStream<Void>.makeStream()
        let request = Task {
            for await _ in gate {}
            return try await transport.makeOffer()
        }
        request.cancel()
        continuation.finish()
        do {
            _ = try await request.value
            Issue.record("Canceled offer unexpectedly connected")
        } catch is CancellationError {}
        await transport.stop()
        do {
            _ = try await transport.makeOffer()
            Issue.record("Stopped transport unexpectedly restarted")
        } catch is CancellationError {}
        do {
            try await transport.applyAnswer("A stopped transport must not parse or resolve this answer")
            Issue.record("Stopped transport unexpectedly accepted an answer")
        } catch is CancellationError {}
        #expect(eventCount.withLock { $0 } == 0)
    }

    @Test func `resolved remote addresses share one same-family ICE and Network plan`() throws {
        let local4 = NWEndpoint.hostPort(host: "192.0.2.1", port: .any)
        let local6 = NWEndpoint.hostPort(host: "2001:db8::1", port: .any)
        let remote4 = NWEndpoint.hostPort(host: "192.0.2.10", port: 4000)
        let remote6 = NWEndpoint.hostPort(host: "2001:db8::10", port: 4000)
        let translated = NWEndpoint.hostPort(host: "2001:db8:64::c000:20a", port: 4000)
        typealias Remote = WatchRealtimeTransport.RemoteAddress
        for (locals, remote, destinations, aliases) in [
            ([local4], Remote(index: 0, original: remote4, addresses: [remote4]), [remote4], []),
            ([local6], Remote(index: 0, original: remote6, addresses: [remote6]), [remote6], []),
            ([local6], Remote(index: 0, original: remote4, addresses: [translated]), [translated], [translated]),
            (
                [local4, local6],
                Remote(index: 0, original: remote4, addresses: [remote4, translated]),
                [remote4, translated],
                [translated]),
        ] {
            let plan = try WatchRealtimeTransport.discoveryPlan(remotes: [remote], locals: locals)
            #expect(plan.pairs.map(\.source) == locals)
            #expect(plan.pairs.map(\.destination) == destinations)
            #expect(plan.destinations == Set(destinations))
            #expect(plan.aliases.map(\.address) == aliases)
            #expect(plan.aliases.allSatisfy { $0.index == 0 })
        }
    }

    @Test func `failed resolution has no fallback and does not discard valid siblings`() throws {
        let local = NWEndpoint.hostPort(host: "2001:db8::1", port: .any)
        let original = NWEndpoint.hostPort(host: "192.0.2.10", port: 4000)
        let sibling = NWEndpoint.hostPort(host: "192.0.2.11", port: 4000)
        let resolved = NWEndpoint.hostPort(host: "2001:db8:64::c000:20b", port: 4000)
        let failed = WatchRealtimeTransport.RemoteAddress(index: 0, original: original, addresses: [])
        let working = WatchRealtimeTransport.RemoteAddress(index: 1, original: sibling, addresses: [resolved, resolved])
        let plan = try WatchRealtimeTransport.discoveryPlan(remotes: [failed, working], locals: [local])
        #expect(plan.pairs.count == 1)
        #expect(plan.pairs.first?.destination == resolved)
        #expect(plan.aliases.count == 1)
        #expect(plan.aliases.first?.index == 1)
        #expect(plan.aliases.first?.address == resolved)
        #expect(plan.destinations == [resolved])
        #expect(!plan.destinations.contains(original))
        #expect(!plan.destinations.contains(sibling))
        do {
            _ = try WatchRealtimeTransport.discoveryPlan(remotes: [failed], locals: [local])
            Issue.record("An empty resolved plan unexpectedly admitted a route")
        } catch {
            let failure = try #require(error as? WatchRealtimeMediaFailure)
            #expect(failure.kind == .network)
        }
    }

    @Test func `expanded endpoint and cross-pair budgets reject the complete oversized plan`() throws {
        let local = NWEndpoint.hostPort(host: "2001:db8::1", port: .any)
        let direct = (1...11).map { index in
            let endpoint = NWEndpoint.hostPort(host: NWEndpoint.Host("2001:db8:1::\(index)"), port: 4000)
            return WatchRealtimeTransport.RemoteAddress(index: index - 1, original: endpoint, addresses: [endpoint])
        }
        let maximum = try WatchRealtimeTransport.discoveryPlan(remotes: Array(direct.prefix(10)), locals: [local])
        #expect(maximum.pairs.count == 10)
        #expect(throws: WatchRealtimeMediaError.self) {
            try WatchRealtimeTransport.discoveryPlan(remotes: direct, locals: [local])
        }
        let expanded = (1...100).map { index in
            WatchRealtimeTransport.RemoteAddress(
                index: index - 1,
                original: .hostPort(host: NWEndpoint.Host("192.0.2.\(index)"), port: 4000),
                addresses: index == 1 ? [.hostPort(host: "2001:db8:64::1", port: 4000)] : [])
        }
        #expect(throws: WatchRealtimeMediaError.self) {
            try WatchRealtimeTransport.discoveryPlan(remotes: expanded, locals: [local])
        }
        let local4 = NWEndpoint.hostPort(host: "192.0.2.200", port: .any)
        let anotherLocal4 = NWEndpoint.hostPort(host: "192.0.2.201", port: .any)
        let mostlyUnusable = (1...100).map { index in
            let address = NWEndpoint.hostPort(host: NWEndpoint.Host("192.0.2.\(index)"), port: 4000)
            return WatchRealtimeTransport.RemoteAddress(
                index: index - 1, original: address, addresses: index == 1 ? [address] : [])
        }
        let oneSeed = try WatchRealtimeTransport.discoveryPlan(remotes: mostlyUnusable, locals: [local4])
        #expect(oneSeed.pairs.count == 1)
        #expect(throws: WatchRealtimeMediaError.self) {
            try WatchRealtimeTransport.discoveryPlan(remotes: mostlyUnusable, locals: [local4, anotherLocal4])
        }
    }

    @Test func `a system-reported proxy path keeps the requested ICE route`() throws {
        typealias Route = WatchRealtimeTransport.Route
        let provider = NWEndpoint.hostPort(host: "198.51.100.20", port: 3478)
        let sibling = NWEndpoint.hostPort(host: "198.51.100.21", port: 3478)
        let tunnelProxy = NWEndpoint.hostPort(host: "fd74:6572:6d6e:7573::2", port: 63868)
        let tunnelPath = Route(source: .hostPort(host: "fd74:6572:6d6e:7573::1", port: 62224), destination: tunnelProxy)
        let tunnelCandidate = NWEndpoint.hostPort(host: "192.0.0.6", port: 62224)
        let discovered = try WatchRealtimeTransport.readyRoute(
            .discover(source: .hostPort(host: "192.0.0.6", port: .any), destination: provider),
            path: tunnelPath,
            proxy: tunnelProxy,
            localCandidates: [])
        #expect(discovered == Route(source: tunnelCandidate, destination: provider))
        let crossPair = Route(source: tunnelCandidate, destination: sibling)
        let retained = try WatchRealtimeTransport.readyRoute(
            .exact(crossPair),
            path: tunnelPath,
            proxy: tunnelProxy,
            localCandidates: [tunnelCandidate])
        #expect(retained == crossPair)

        let lanProxy = NWEndpoint.hostPort(host: "192.0.2.198", port: 63868)
        let lanSource = NWEndpoint.hostPort(host: "192.0.2.97", port: 55176)
        let sameHost = try WatchRealtimeTransport.readyRoute(
            .discover(source: .hostPort(host: "192.0.2.97", port: .any), destination: provider),
            path: Route(source: lanSource, destination: lanProxy),
            proxy: lanProxy,
            localCandidates: [])
        #expect(sameHost == Route(source: lanSource, destination: provider))
    }

    @Test func `a remote address the system did not report as its proxy still ends the flow`() throws {
        typealias Route = WatchRealtimeTransport.Route
        let provider = NWEndpoint.hostPort(host: "198.51.100.20", port: 3478)
        let requested = NWEndpoint.hostPort(host: "192.0.2.97", port: .any)
        let source = NWEndpoint.hostPort(host: "192.0.2.97", port: 55176)
        let other = NWEndpoint.hostPort(host: "192.0.2.198", port: 63868)
        let direct = Route(source: source, destination: provider)
        let discover = WatchRealtimeTransport.Binding.discover(source: requested, destination: provider)
        #expect(try WatchRealtimeTransport
            .readyRoute(discover, path: direct, proxy: nil, localCandidates: []) == direct)
        for proxy in [nil, provider] {
            #expect(throws: WatchRealtimeMediaError.self) {
                try WatchRealtimeTransport.readyRoute(
                    discover,
                    path: Route(source: source, destination: other),
                    proxy: proxy,
                    localCandidates: [])
            }
        }
        #expect(throws: WatchRealtimeMediaError.self) {
            try WatchRealtimeTransport.readyRoute(
                discover,
                path: Route(source: .hostPort(host: "192.0.2.98", port: 55176), destination: provider),
                proxy: nil,
                localCandidates: [])
        }
        #expect(throws: WatchRealtimeMediaError.self) {
            try WatchRealtimeTransport.readyRoute(
                .exact(direct),
                path: Route(source: source, destination: other),
                proxy: other,
                localCandidates: [])
        }
    }

    @Test func `native Opus encodes raw RTP and decodes variable packet durations`() throws {
        let codec = try WatchOpusCodec()
        var packets = 0
        var decodedFrames = 0
        var energy = 0.0
        for index in 0..<20 {
            let pcm = try #require(AVAudioPCMBuffer(pcmFormat: codec.pcmFormat, frameCapacity: 960))
            pcm.frameLength = 960
            let samples = try #require(pcm.floatChannelData)[0]
            for sample in 0..<960 {
                samples[sample] = Float(sin(Double(index * 960 + sample) * 2 * .pi * 440 / 48000) * 0.25)
            }
            guard let packet = try codec.encode(pcm) else { continue }
            let decoded = try codec.decode(packet)
            packets += 1
            decodedFrames += Int(decoded.frameLength)
            let output = try #require(decoded.floatChannelData)[0]
            for sample in 0..<Int(decoded.frameLength) {
                energy += Double(output[sample] * output[sample])
            }
        }
        #expect(packets >= 19)
        #expect(decodedFrames >= 18000)
        #expect(sqrt(energy / Double(max(1, decodedFrames))) > 0.01)

        // The CELT silence fixture is a 20 ms frame. RFC 6716 §3.2.3 permits
        // two equal-sized frames under code 1, independently of our encoder's framing.
        for (packet, frames) in [(Data([0xF8, 0xFF, 0xFE]), 960), (Data([0xF9, 0xFF, 0xFE, 0xFF, 0xFE]), 1920)] {
            let decoder = try WatchOpusCodec()
            var total = 0
            for _ in 0..<20 {
                try total += Int(decoder.decode(packet).frameLength)
            }
            #expect(total >= frames * 19)
        }
    }
}

extension WatchRealtimeMediaTests {
    @Test func `media session defaults to direct and only relay has PCM input`() async {
        let direct = WatchRealtimeMediaSession { _ in }
        let relay = WatchRealtimeMediaSession(useGatewayAudio: true) { _ in }
        #expect(direct.relayInput == nil)
        #expect(relay.relayInput != nil)
        await #expect(throws: WatchRealtimeMediaError.self) {
            try await relay.applyAnswer("")
        }
    }

    @Test func `playback meter measures rendered PCM and drops silent stale and cleared levels`() throws {
        let meter = WatchRealtimePlaybackMeter()
        let format = try WatchRelayPCMCodec().pcmFormat
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 32))
        buffer.frameLength = 32
        let samples = try #require(buffer.floatChannelData)[0]
        let start = ContinuousClock.now
        #expect(meter.level(at: start) == 0)

        samples.update(repeating: -0.125, count: 32)
        meter.record(buffer, at: start)
        #expect(meter.level(at: start) == 0.5)
        #expect(meter.level(at: start + .milliseconds(200)) == 0)

        let silence = start + .milliseconds(20)
        samples.update(repeating: 0, count: 32)
        meter.record(buffer, at: silence)
        #expect(meter.level(at: silence) == 0)

        let voiced = start + .milliseconds(40)
        samples.update(repeating: 0.5, count: 32)
        meter.record(buffer, at: voiced)
        #expect(meter.level(at: voiced) == 1)

        let clear = start + .milliseconds(60)
        meter.reset(at: clear)
        meter.record(buffer, at: voiced)
        #expect(meter.level(at: clear) == 0)
    }

    @Test func `relay PCM capture is 100 milliseconds of signed little-endian mono`() throws {
        let codec = try WatchRelayPCMCodec()
        var samples = [Float](repeating: 0, count: Int(WatchRelayPCMCodec.frameCount))
        samples.replaceSubrange(0..<6, with: [-2, -0.5, 0, 0.5, 2, .nan])
        let packet = samples.withUnsafeBufferPointer { codec.encode($0) }
        #expect(codec.pcmFormat.sampleRate == 24000)
        #expect(codec.pcmFormat.channelCount == 1)
        #expect(packet.count == 4800)
        #expect(Array(packet.prefix(12)) == [0, 128, 0, 192, 0, 0, 0, 64, 255, 127, 0, 0])
    }

    @Test func `relay PCM rejects a packet larger than playback capacity`() throws {
        let codec = try WatchRelayPCMCodec()
        let packet = Data(count: Int(WatchRelayPlayback.frameLimit) * 2 + 1)
        #expect(throws: WatchRealtimeMediaError.self) { try codec.decode(packet) }
    }

    @Test func `relay PCM joins split samples and clears partial bytes`() throws {
        let codec = try WatchRelayPCMCodec()
        #expect(try codec.decode(Data()) == nil)
        #expect(try codec.decode(Data([255])) == nil)
        let bytes = Data([99, 127, 0, 128, 0])
        let first = try #require(try codec.decode(bytes.dropFirst()))
        try #require(first.frameLength == 2)
        let firstSamples = try #require(first.floatChannelData)[0]
        #expect(firstSamples[0] == Float(32767) / 32768)
        #expect(firstSamples[1] == -1)
        let second = try #require(try codec.decode(Data([64])))
        try #require(second.frameLength == 1)
        #expect(second.floatChannelData?[0][0] == 0.5)
        #expect(try codec.decode(Data([255])) == nil)
        codec.clear()
        let afterClear = try #require(try codec.decode(Data([0, 192])))
        #expect(afterClear.floatChannelData?[0][0] == -0.5)
    }

    @Test func `relay playback preserves queued audio and settles marks on clear but not stop`() throws {
        let queue = DispatchQueue(label: "ai.openclaw.watch.test.relay-playback")
        let playback = WatchRelayPlayback(queue: queue)
        let engine = AVAudioEngine()
        let format = try WatchRelayPCMCodec().pcmFormat
        let capacity = WatchRelayPlayback.frameLimit
        let full = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity))
        full.frameLength = capacity
        let samples = try #require(full.floatChannelData)[0]
        samples.update(repeating: 0.25, count: Int(capacity))
        let short = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1))
        short.frameLength = 1
        let shortSample = try #require(short.floatChannelData)[0]
        shortSample[0] = 0

        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 480)
        engine.attach(playback.player)
        engine.connect(playback.player, to: engine.mainMixerNode, format: format)
        try engine.start()
        defer {
            queue.sync { playback.stop() }
            engine.stop()
        }

        let marks = Mutex<[Int]>([])
        try #require(queue.sync { playback.schedule(full) })
        #expect(!queue.sync { playback.schedule(short) })
        #expect(queue.sync { playback.player.isPlaying })
        let rendered = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 480))
        try #require(engine.renderOffline(480, to: rendered) == .success)
        #expect(rendered.floatChannelData?[0][240] == 0.25)
        try #require(queue.sync { playback.mark { marks.withLock { $0.append(1) } } })
        #expect(marks.withLock { $0 }.isEmpty)
        queue.sync { playback.clear() }
        #expect(marks.withLock { $0 } == [1])
        try #require(queue.sync { playback.schedule(short) })
        try #require(queue.sync { playback.mark { marks.withLock { $0.append(2) } } })
        queue.sync { playback.stop() }
        try #require(queue.sync { playback.mark { marks.withLock { $0.append(3) } } })
        #expect(marks.withLock { $0 } == [1, 3])
    }

    @Test func `relay rejects early muted and stale microphone audio`() throws {
        let capture = WatchRelayInput()
        let mic = Data(repeating: 21, count: 4800)
        capture.setMuted(false)
        capture.append(mic, samples: 0)
        #expect(try capture.take(sessionID: "r") == nil)
        capture.activate()
        capture.append(mic, samples: 2400)
        capture.setMuted(true)
        capture.append(mic, samples: 4800)
        let muted = try #require(try capture.take(sessionID: "r"))
        #expect(muted.timestamp == 200)
        #expect(Data(base64Encoded: muted.audioBase64) == Data(count: mic.count))
        capture.setMuted(false)
        capture.append(mic, samples: 7200)
        capture.append(mic, samples: 9600)
        let batch = try #require(try capture.take(sessionID: "r"))
        #expect(batch.timestamp == 300)
        #expect(Data(base64Encoded: batch.audioBase64) == mic + mic)
        capture.append(mic, samples: 12000)
        capture.finish()
        capture.append(mic, samples: 14400)
        #expect(try capture.take(sessionID: "r") == nil)
    }

    @Test func `relay upload recovers after 1.2 seconds and rejects more than two seconds`() throws {
        let input = WatchRelayInput()
        let packet = Data([0, 0x40]) + Data(count: 4798)
        input.activate()
        input.setMuted(false)

        for index in 0..<12 {
            input.append(packet, samples: UInt64(index * 2400))
        }
        let recovered = try #require(try input.take(sessionID: "r"))
        #expect(recovered.timestamp == 0)
        let expected = (0..<12).reduce(into: Data()) { data, _ in data.append(packet) }
        #expect(Data(base64Encoded: recovered.audioBase64) == expected)

        for index in 12..<32 {
            input.append(packet, samples: UInt64(index * 2400))
        }
        let atLimit = try #require(try input.take(sessionID: "r"))
        #expect(atLimit.timestamp == 1200)
        #expect(Data(base64Encoded: atLimit.audioBase64)?.count == 96000)

        for index in 32..<52 {
            input.append(packet, samples: UInt64(index * 2400))
        }
        input.append(Data([0, 0x40]), samples: 52 * 2400)
        #expect(throws: WatchRealtimeMediaFailure.self) { try input.take(sessionID: "r") }
        input.finish()
    }

    @Test func `relay prefill plays jittered 20 millisecond packets without gaps`() throws {
        try Self.withRelayBufferPlayback { fixture in
            let arrivals = [0, 0, 20, 20, 160, 160, 160, 160, 180, 180, 180, 180, 320, 320, 320, 320]
            let leadPacket = 11
            let start = arrivals[leadPacket]
            var nextPacket = 0

            for time in stride(from: 0, through: start + arrivals.count * 20, by: 20) {
                while nextPacket < arrivals.count, arrivals[nextPacket] == time {
                    try fixture.schedule(Float(nextPacket + 1) / 32)
                    if nextPacket < leadPacket {
                        #expect(!fixture.playback.player.isPlaying)
                    } else if nextPacket == leadPacket {
                        #expect(fixture.playback.player.isPlaying)
                    }
                    nextPacket += 1
                }
                let index = (time - start) / 20
                try fixture.expectRendered(index >= 0 && index < arrivals.count ? Float(index + 1) / 32 : 0)
            }
        }
    }

    @Test func `relay audio done immediately plays a short reply`() throws {
        let queue = DispatchQueue(label: "ai.openclaw.watch.test.relay-two-replies")
        let fixture = try RelayBufferPlayback(queue: queue)
        defer {
            queue.sync { fixture.playback.stop() }
            fixture.engine.stop()
        }
        let played = DispatchSemaphore(value: 0)
        try queue.sync {
            try fixture.schedule(0.25)
            try fixture.schedule(-0.25)
            try #require(fixture.playback.mark { played.signal() })
            #expect(!fixture.playback.player.isPlaying)
            try fixture.expectRendered(0)

            fixture.playback.finishOutput()
            #expect(fixture.playback.player.isPlaying)
            try fixture.expectRendered(0.25)
            try fixture.expectRendered(-0.25)
            try fixture.expectRendered(0)
        }
        try #require(played.wait(timeout: .now() + .seconds(2)) == .success)
        try queue.sync {
            try fixture.schedule(0.5)
            fixture.playback.finishOutput()
            try fixture.expectRendered(0.5)
            try fixture.expectRendered(0)
        }
    }

    @Test func `relay starts a short reply even without audio done`() async throws {
        let queue = DispatchQueue(label: "ai.openclaw.watch.test.relay-timeout")
        let fixture = try RelayBufferPlayback(queue: queue)
        defer { queue.sync { fixture.playback.stop() }
            fixture.engine.stop()
        }
        try queue.sync {
            try fixture.schedule(0.25)
            #expect(!fixture.playback.player.isPlaying)
        }

        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(2)
        while !queue.sync(execute: { fixture.playback.player.isPlaying }) {
            try #require(clock.now < deadline)
            try await clock.sleep(for: .milliseconds(10))
        }
        try queue.sync { try fixture.expectRendered(0.25) }
    }

    @Test func `relay overflow drains admitted PCM and clear cancels a stale failure`() throws {
        let queue = DispatchQueue(label: "ai.openclaw.watch.test.relay-drain")
        let fixture = try RelayBufferPlayback(queue: queue)
        defer { queue.sync { fixture.playback.stop() }
            fixture.engine.stop()
        }
        let drained = DispatchSemaphore(value: 0)
        try queue.sync {
            try fixture.schedule(0.25)
            fixture.playback.drain { drained.signal() }
            #expect(fixture.playback.player.isPlaying)
            #expect(drained.wait(timeout: .now()) == .timedOut)
            try fixture.expectRendered(0.25)
            try fixture.expectRendered(0)
        }
        try #require(drained.wait(timeout: .now() + .seconds(2)) == .success)

        try queue.sync {
            try fixture.schedule(-0.25)
            fixture.playback.drain { drained.signal() }
            fixture.playback.clear()
            try fixture.expectRendered(0)
        }
        #expect(queue.sync { drained.wait(timeout: .now()) } == .timedOut)
    }

    @Test func `relay clear during prefill drops stale audio and acknowledges its mark once`() throws {
        try Self.withRelayBufferPlayback { fixture in
            let acknowledgments = Mutex(0)
            try fixture.schedule(0.25)
            try #require(fixture.playback.mark { acknowledgments.withLock { $0 += 1 } })
            #expect(!fixture.playback.player.isPlaying)
            #expect(acknowledgments.withLock { $0 } == 0)

            fixture.playback.clear()
            fixture.playback.finishOutput()
            #expect(!fixture.playback.player.isPlaying)
            #expect(acknowledgments.withLock { $0 } == 1)
            try fixture.expectRendered(0)

            try fixture.schedule(-0.25)
            #expect(!fixture.playback.player.isPlaying)
            fixture.playback.finishOutput()
            try fixture.expectRendered(-0.25)
            try fixture.expectRendered(0)
            #expect(acknowledgments.withLock { $0 } == 1)
        }
    }

    private nonisolated static func withRelayBufferPlayback(
        _ exercise: @Sendable (RelayBufferPlayback) throws -> Void) throws
    {
        let queue = DispatchQueue(label: "ai.openclaw.watch.test.relay-buffer")
        try queue.sync {
            let fixture = try RelayBufferPlayback(queue: queue)
            defer {
                fixture.playback.stop()
                fixture.engine.stop()
            }
            try exercise(fixture)
        }
    }

    private struct RelayBufferPlayback {
        private static let packetFrames: AVAudioFrameCount = 480
        let playback: WatchRelayPlayback
        let engine = AVAudioEngine()
        private let format: AVAudioFormat
        private let rendered: AVAudioPCMBuffer

        init(queue: DispatchQueue) throws {
            self.playback = WatchRelayPlayback(queue: queue)
            self.format = try WatchRelayPCMCodec().pcmFormat
            self.rendered = try #require(AVAudioPCMBuffer(pcmFormat: self.format, frameCapacity: Self.packetFrames))
            try self.engine.enableManualRenderingMode(
                .offline,
                format: self.format,
                maximumFrameCount: Self.packetFrames)
            self.engine.attach(self.playback.player)
            self.engine.connect(self.playback.player, to: self.engine.mainMixerNode, format: self.format)
            try self.engine.start()
        }

        func schedule(_ value: Float) throws {
            let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: Self.packetFrames))
            buffer.frameLength = Self.packetFrames
            let samples = try #require(buffer.floatChannelData)[0]
            samples.update(repeating: value, count: Int(Self.packetFrames))
            try #require(self.playback.schedule(buffer))
        }

        func expectRendered(_ value: Float, sourceLocation: SourceLocation = #_sourceLocation) throws {
            try #require(self.engine.renderOffline(Self.packetFrames, to: self.rendered) == .success)
            try #require(self.rendered.frameLength == Self.packetFrames)
            let samples = try #require(rendered.floatChannelData)[0]
            let frames = UnsafeBufferPointer(start: samples, count: Int(Self.packetFrames))
            #expect(
                frames.allSatisfy { abs($0 - value) < 0.0001 },
                "Expected packet sample \(value)",
                sourceLocation: sourceLocation)
        }
    }
}
