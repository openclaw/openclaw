#!/usr/bin/env python3
"""Native Talk endpoint comparison. No provider account or API key is required.

Usage on a disposable Mac (never an operator's daily account):
  python3 talk-endpoint-proof.py --repo /path/to/openclaw --disposable-mac
  python3 talk-endpoint-proof.py --repo /path/to/openclaw --disposable-mac --ios

macOS: macOS 26.2+, Xcode 26.4+/Swift 6.3+, Node/pnpm matching package.json.
iOS: additionally Xcode 27.1+, iOS simulator runtime, xcodegen, pinned Swift tools,
and the Watch Rust prerequisites documented in apps/ios/README.md.
The iOS lane creates and deletes its own simulator. It never uses an existing one.

This script embeds the complete source/test patches; no branch or PR is needed.
It builds the actual apps and tests. Gateway replies are test fixtures; ElevenLabs
HTTP uses a real loopback server. A test-only interceptor records the original
fake-key request URL, then forwards it only to that server. macOS tests also get an OS
network sandbox. No microphone, real Gateway, model, or ElevenLabs key is needed.
Audio routing to physical speakers is not the assertion under test.

--inspect extracts the patches/manifest without running any commands or tests.
Results, logs and patches stay in --output. Owned worktrees and homes are removed
unless --keep-worktrees is selected. Builds may take tens of minutes; run this
script in the background and return results.json plus the endpoint JSON/logs.
"""
import argparse
import hashlib
import json
import os
import pathlib
import re
import shlex
import shutil
import signal
import subprocess
import sys
import time
from urllib.parse import urlsplit

BASE = "9bb30369d91884a7f34841b52ddafbcc90ce25cc"
PATCHES = {"source.patch":"diff --git a/apps/ios/Sources/Voice/TalkModeManager.swift b/apps/ios/Sources/Voice/TalkModeManager.swift\nindex 5ab1ba3ddc53b..e2dfae777a931 100644\n--- a/apps/ios/Sources/Voice/TalkModeManager.swift\n+++ b/apps/ios/Sources/Voice/TalkModeManager.swift\n@@ -294,6 +294,7 @@ final class TalkModeManager {\n     private var pendingRealtimeIssue: TalkRuntimeIssue?\n     private var realtimeRelayStartIssue: TalkRuntimeIssue?\n     private var apiKey: String?\n+    private var elevenLabsBaseUrl: String?\n     private var voiceAliases: [String: String] = [:]\n     private var interruptOnSpeech: Bool = true\n     private var gatewaySpeechLocaleID: String?\n@@ -3318,7 +3319,7 @@ final class TalkModeManager {\n             if speechContext.canUseElevenLabs, let apiKey = speechContext.apiKey, let voiceId = speechContext.voiceId {\n                 self.startSpeechInterruptionRecognitionIfNeeded()\n                 self.setStatus(String(localized: \"Speaking…\"), phase: .speaking)\n-                let result = await self.playElevenLabsSpeech(\n+                let result = try await self.playElevenLabsSpeech(\n                     cleaned, context: speechContext, apiKey: apiKey, voiceId: voiceId)\n                 guard !Task.isCancelled, self.speechGeneration == speechGeneration else { return false }\n                 if !result.finished, let interruptedAt = result.interruptedAt {\n@@ -3653,9 +3654,10 @@ final class TalkModeManager {\n             language: context.language)\n         let id = UUID()\n         let task = Task<[Data]?, Never> { [weak self] in\n-            let stream = ElevenLabsTTSClient(apiKey: apiKey).streamSynthesize(voiceId: voiceId, request: request)\n             var chunks: [Data] = []\n             do {\n+                let client = try ElevenLabsTTSClient(apiKey: apiKey, talkBaseUrl: context.baseUrl)\n+                let stream = client.streamSynthesize(voiceId: voiceId, request: request)\n                 for try await chunk in stream {\n                     try Task.checkCancellation()\n                     chunks.append(chunk)\n@@ -3815,12 +3817,15 @@ final class TalkModeManager {\n         let outputFormat = self.resolvedElevenLabsOutputFormat(directive?.outputFormat)\n \n         let apiKey = self.resolvedElevenLabsAPIKey()\n+        let baseUrl = self.elevenLabsBaseUrl\n         let voiceId = await resolveVoiceId(\n             preferred: preferredVoice,\n             apiKey: apiKey,\n+            baseUrl: baseUrl,\n             speechGeneration: speechGeneration)\n         return IncrementalSpeechContext(\n             apiKey: apiKey,\n+            baseUrl: baseUrl,\n             voiceId: voiceId,\n             modelId: modelId,\n             outputFormat: outputFormat,\n@@ -3892,13 +3897,17 @@ final class TalkModeManager {\n                 return false\n             }\n         }\n-        let result = await self.playElevenLabsSpeech(\n-            text, context: context, apiKey: apiKey, voiceId: voiceId, prefetchedAudio: prefetchedAudio)\n-        guard self.isCurrentSpeechGeneration(speechGeneration) else { return false }\n-        if !result.finished, let interruptedAt = result.interruptedAt {\n-            self.lastInterruptedAtSeconds = interruptedAt\n+        do {\n+            let result = try await self.playElevenLabsSpeech(\n+                text, context: context, apiKey: apiKey, voiceId: voiceId, prefetchedAudio: prefetchedAudio)\n+            guard self.isCurrentSpeechGeneration(speechGeneration) else { return false }\n+            if !result.finished, let interruptedAt = result.interruptedAt {\n+                self.lastInterruptedAtSeconds = interruptedAt\n+            }\n+            return result.finished\n+        } catch {\n+            return false\n         }\n-        return result.finished\n     }\n \n     private func playElevenLabsSpeech(\n@@ -3906,9 +3915,9 @@ final class TalkModeManager {\n         context: IncrementalSpeechContext,\n         apiKey: String,\n         voiceId: String,\n-        prefetchedAudio: IncrementalPrefetchedAudio? = nil) async -> StreamingPlaybackResult\n+        prefetchedAudio: IncrementalPrefetchedAudio? = nil) async throws -> StreamingPlaybackResult\n     {\n-        let client = ElevenLabsTTSClient(apiKey: apiKey)\n+        let client = try ElevenLabsTTSClient(apiKey: apiKey, talkBaseUrl: context.baseUrl)\n         let request = ElevenLabsTTSRequest(\n             text: text,\n             directive: context.directive,\n@@ -3967,6 +3976,7 @@ extension TalkModeManager {\n     private func resolveVoiceId(\n         preferred: String?,\n         apiKey: String?,\n+        baseUrl: String?,\n         speechGeneration: Int) async -> String?\n     {\n         guard let apiKey, !apiKey.isEmpty else { return nil }\n@@ -3987,7 +3997,7 @@ extension TalkModeManager {\n         }\n \n         do {\n-            let voices = try await ElevenLabsTTSClient(apiKey: apiKey).listVoices()\n+            let voices = try await ElevenLabsTTSClient(apiKey: apiKey, talkBaseUrl: baseUrl).listVoices()\n             guard self.isCurrentSpeechGeneration(speechGeneration) else { return nil }\n             guard let first = voices.first else {\n                 self.logger.warning(\"elevenlabs voices list empty\")\n@@ -4290,7 +4300,14 @@ extension TalkModeManager {\n         self.configuredProviderModelId = parsed.configuredModelId\n         self.defaultOutputFormat = parsed.defaultOutputFormat\n \n-        self.apiKey = parsed.route.gatewayOwnsCredentials ? nil : Self.normalizedTalkApiKey(parsed.rawConfigApiKey)\n+        let apiKey = parsed.route.gatewayOwnsCredentials ? nil : Self.normalizedTalkApiKey(parsed.rawConfigApiKey)\n+        let baseUrl = parsed.snapshot.providerConfig?[\"baseUrl\"]?.stringValue\n+        if self.apiKey != apiKey || self.elevenLabsBaseUrl != baseUrl {\n+            self.fallbackVoiceId = nil\n+            self.pcmFormatUnavailable = false\n+        }\n+        self.apiKey = apiKey\n+        self.elevenLabsBaseUrl = baseUrl\n         if parsed.route.gatewayOwnsCredentials {\n             let credentialProvider = parsed.route.usesRealtime\n                 ? (parsed.snapshot.realtime.provider ?? parsed.snapshot.activeProvider)\n@@ -4902,6 +4919,7 @@ extension TalkModeManager {\n \n private struct IncrementalSpeechContext: Equatable {\n     let apiKey: String?\n+    let baseUrl: String?\n     let voiceId: String?\n     let modelId: String?\n     let outputFormat: String?\ndiff --git a/apps/macos/Sources/OpenClaw/TalkModeRuntime.swift b/apps/macos/Sources/OpenClaw/TalkModeRuntime.swift\nindex 246deca09bbad..1b2e1a8cca140 100644\n--- a/apps/macos/Sources/OpenClaw/TalkModeRuntime.swift\n+++ b/apps/macos/Sources/OpenClaw/TalkModeRuntime.swift\n@@ -969,6 +969,7 @@ extension TalkModeRuntime {\n         let cleanedText: String\n         let directive: TalkDirective?\n         let apiKey: String?\n+        let baseUrl: String?\n         let voiceId: String?\n         let voicePreset: String?\n         let language: String?\n@@ -1006,6 +1007,7 @@ extension TalkModeRuntime {\n         }\n \n         let apiKey = self.config?.apiKey?.trimmingCharacters(in: .whitespacesAndNewlines)\n+        let baseUrl = self.config?.snapshot.providerConfig?[\"baseUrl\"]?.stringValue\n         let preferredVoice = resolvedVoice ?? self.currentVoiceId\n         let voicePreset = preferredVoice\n         let provider = self.config?.snapshot.activeProvider ?? Self.defaultTalkProvider\n@@ -1013,7 +1015,7 @@ extension TalkModeRuntime {\n         let language = ElevenLabsTTSClient.validatedLanguage(directive?.language)\n \n         let voiceId: String? = if provider == Self.defaultTalkProvider, let apiKey, !apiKey.isEmpty {\n-            await self.resolveVoiceId(preferred: preferredVoice, apiKey: apiKey)\n+            await self.resolveVoiceId(preferred: preferredVoice, apiKey: apiKey, baseUrl: baseUrl)\n         } else if provider == Self.mlxTalkProvider || provider == Self.systemTalkProvider {\n             nil\n         } else {\n@@ -1042,6 +1044,7 @@ extension TalkModeRuntime {\n             cleanedText: cleaned,\n             directive: directive,\n             apiKey: apiKey,\n+            baseUrl: baseUrl,\n             voiceId: voiceId,\n             voicePreset: voicePreset,\n             language: language,\n@@ -1076,7 +1079,7 @@ extension TalkModeRuntime {\n \n         let request = makeRequest(outputFormat: outputFormat)\n         self.ttsLogger.info(\"talk TTS synth timeout=\\(input.synthTimeoutSeconds, privacy: .public)s\")\n-        let client = ElevenLabsTTSClient(apiKey: apiKey)\n+        let client = try ElevenLabsTTSClient(apiKey: apiKey, talkBaseUrl: input.baseUrl)\n         let stream = client.streamSynthesize(voiceId: voiceId, request: request)\n         guard self.isCurrent(input.generation) else { return }\n \n@@ -1242,7 +1245,7 @@ extension TalkModeRuntime {\n         return true\n     }\n \n-    private func resolveVoiceId(preferred: String?, apiKey: String) async -> String? {\n+    private func resolveVoiceId(preferred: String?, apiKey: String, baseUrl: String?) async -> String? {\n         let trimmed = preferred?.trimmingCharacters(in: .whitespacesAndNewlines) ?? \"\"\n         if !trimmed.isEmpty {\n             if let resolved = TalkVoiceAliases.resolve(trimmed, aliases: self.config?.snapshot.voiceAliases ?? [:]) {\n@@ -1255,7 +1258,7 @@ extension TalkModeRuntime {\n         }\n \n         do {\n-            let voices = try await ElevenLabsTTSClient(apiKey: apiKey).listVoices()\n+            let voices = try await ElevenLabsTTSClient(apiKey: apiKey, talkBaseUrl: baseUrl).listVoices()\n             guard let first = voices.first else {\n                 self.ttsLogger.error(\"elevenlabs voices list empty\")\n                 return nil\n@@ -1442,6 +1445,11 @@ extension TalkModeRuntime {\n     }\n \n     func commitTalkConfig(_ cfg: TalkModeGatewayConfigState) {\n+        let previousBaseUrl = self.config?.snapshot.providerConfig?[\"baseUrl\"]?.stringValue\n+        let baseUrl = cfg.snapshot.providerConfig?[\"baseUrl\"]?.stringValue\n+        if self.config?.apiKey != cfg.apiKey || previousBaseUrl != baseUrl {\n+            self.fallbackVoiceId = nil\n+        }\n         self.config = cfg\n         if !self.voiceOverrideActive {\n             self.currentVoiceId = cfg.voiceId\ndiff --git a/apps/shared/OpenClawKit/Sources/OpenClawKit/ElevenLabsKitShim.swift b/apps/shared/OpenClawKit/Sources/OpenClawKit/ElevenLabsKitShim.swift\nindex 59d1ff5417883..8a0df1429fb5f 100644\n--- a/apps/shared/OpenClawKit/Sources/OpenClawKit/ElevenLabsKitShim.swift\n+++ b/apps/shared/OpenClawKit/Sources/OpenClawKit/ElevenLabsKitShim.swift\n@@ -1,5 +1,6 @@\n #if Talk && canImport(ElevenLabsKit)\n @_exported import ElevenLabsKit\n+import Foundation\n \n public typealias ElevenLabsTTSRequest = ElevenLabsKit.ElevenLabsTTSRequest\n public typealias ElevenLabsTTSClient = ElevenLabsKit.ElevenLabsTTSClient\n@@ -8,6 +9,20 @@ public typealias StreamingAudioPlayer = ElevenLabsKit.StreamingAudioPlayer\n public typealias PCMStreamingAudioPlayer = ElevenLabsKit.PCMStreamingAudioPlayer\n public typealias StreamingPlaybackResult = ElevenLabsKit.StreamingPlaybackResult\n \n+extension ElevenLabsTTSClient {\n+    public init(apiKey: String, talkBaseUrl: String?) throws {\n+        guard let value = talkBaseUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {\n+            self.init(apiKey: apiKey)\n+            return\n+        }\n+        guard let url = URL(string: value),\n+              let scheme = url.scheme?.lowercased(), [\"http\", \"https\"].contains(scheme),\n+              url.host?.isEmpty == false\n+        else { throw URLError(.badURL) }\n+        self.init(apiKey: apiKey, baseUrl: url)\n+    }\n+}\n+\n extension ElevenLabsTTSRequest {\n     public init(\n         text: String,\n","macos-tests.patch":"diff --git a/apps/macos/Tests/OpenClawIPCTests/TalkModeRuntimeReplyTests.swift b/apps/macos/Tests/OpenClawIPCTests/TalkModeRuntimeReplyTests.swift\nindex a6a07e88018d8..e213efa4f18ac 100644\n--- a/apps/macos/Tests/OpenClawIPCTests/TalkModeRuntimeReplyTests.swift\n+++ b/apps/macos/Tests/OpenClawIPCTests/TalkModeRuntimeReplyTests.swift\n@@ -1,4 +1,5 @@\n import Foundation\n+import os\n import Testing\n @testable import OpenClaw\n @testable import OpenClawKit\n@@ -13,8 +14,68 @@ enum TalkCustodyCase: Equatable, Sendable {\n     case malformedProbe, unavailableProbe, cancelledUnknownReceipt\n }\n \n+private final class TalkEndpointURLProtocol: URLProtocol, @unchecked Sendable {\n+    static let requests = OSAllocatedUnfairLock(initialState: [URL]())\n+    static let endpoint = OSAllocatedUnfairLock<URL?>(initialState: nil)\n+    private let loadTask = OSAllocatedUnfairLock<URLSessionDataTask?>(initialState: nil)\n+\n+    override class func canInit(with request: URLRequest) -> Bool {\n+        request.value(forHTTPHeaderField: \"xi-api-key\") == \"talk-endpoint-fixture\" &&\n+            request.url?.host != \"127.0.0.1\"\n+    }\n+\n+    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }\n+\n+    override func startLoading() {\n+        guard let url = self.request.url,\n+              let endpoint = Self.endpoint.withLock({ $0 }),\n+              var local = URLComponents(url: url, resolvingAgainstBaseURL: false)\n+        else {\n+            self.client?.urlProtocol(self, didFailWithError: URLError(.badURL))\n+            return\n+        }\n+        Self.requests.withLock { $0.append(url) }\n+        print(\"TALK_ENDPOINT_REQUEST \\(url.absoluteString)\")\n+        local.scheme = endpoint.scheme\n+        local.host = endpoint.host\n+        local.port = endpoint.port\n+        guard let localURL = local.url else {\n+            self.client?.urlProtocol(self, didFailWithError: URLError(.badURL))\n+            return\n+        }\n+        var request = self.request\n+        request.url = localURL\n+        let task = URLSession.shared.dataTask(with: request) { [weak self] data, response, error in\n+            guard let self else { return }\n+            if let error {\n+                self.client?.urlProtocol(self, didFailWithError: error)\n+                return\n+            }\n+            guard let response else {\n+                self.client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))\n+                return\n+            }\n+            self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)\n+            if let data { self.client?.urlProtocol(self, didLoad: data) }\n+            self.client?.urlProtocolDidFinishLoading(self)\n+        }\n+        self.loadTask.withLock { $0 = task }\n+        task.resume()\n+    }\n+\n+    override func stopLoading() {\n+        let task = self.loadTask.withLock { value in\n+            let task = value\n+            value = nil\n+            return task\n+        }\n+        task?.cancel()\n+    }\n+}\n+\n private actor TalkReplyWire {\n     enum Scenario: Equatable, Sendable {\n+        case elevenLabs(baseURL: String, configuredVoice: Bool)\n         case gatewayPCM(truncated: Bool)\n         case terminalAck\n         case terminalSendFailure\n@@ -38,7 +99,7 @@ private actor TalkReplyWire {\n \n     static let runID = \"synthetic-talk-run\"\n     static let sessionKey = \"synthetic-talk-session\"\n-    let scenario: Scenario\n+    private(set) var scenario: Scenario\n     private var methods: [String] = []\n     private var waitRunIDs: [String] = []\n     private var sendKeys: [String] = []\n@@ -57,6 +118,10 @@ private actor TalkReplyWire {\n         self.scenario = scenario\n     }\n \n+    func setElevenLabsEndpoint(_ baseURL: String) {\n+        self.scenario = .elevenLabs(baseURL: baseURL, configuredVoice: false)\n+    }\n+\n     func waitFor(_ method: String, count: Int = 1) async throws {\n         try await self.changed.wait(\"\\(method) request \\(count)\") {\n             self.methods.filter { $0 == method }.count >= count\n@@ -110,6 +175,10 @@ private actor TalkReplyWire {\n         self.changed.notify()\n         switch method {\n         case \"talk.config\":\n+            if case let .elevenLabs(baseURL, configuredVoice) = self.scenario {\n+                let voice = configuredVoice ? #\",\"voiceId\":\"EXAVITQu4vr4xnSDxMaL\"\"# : \"\"\n+                return #\"{\"config\":{\"talk\":{\"resolved\":{\"provider\":\"elevenlabs\",\"config\":{\"apiKey\":\"talk-endpoint-fixture\",\"baseUrl\":\"\\#(baseURL)\",\"outputFormat\":\"pcm_24000\"\\#(voice)}},\"interruptOnSpeech\":false}}}\"#\n+            }\n             return #\"{\"config\":{\"talk\":{\"resolved\":{\"provider\":\"fixture\",\"config\":{}},\"interruptOnSpeech\":false}}}\"#\n         case \"talk.speak\":\n             if case let .gatewayPCM(truncated) = self.scenario {\n@@ -389,10 +458,9 @@ private func makeTalkReplyFixture(\n         stopBuffered: { nil },\n         stopSystem: { await sink.recordSystemVoice() },\n         stopMLX: {})\n-    let preview: AppState? = if case .gatewayPCM = scenario {\n-        await AppState(preview: true)\n-    } else {\n-        nil\n+    let preview: AppState? = switch scenario {\n+    case .gatewayPCM, .elevenLabs: await AppState(preview: true)\n+    default: nil\n     }\n     let runtime = TalkModeRuntime(\n         state: { nil },\n@@ -431,6 +499,54 @@ extension TalkModeRuntime {\n \n @Suite(.testWaitLimit)\n struct TalkModeRuntimeReplyTests {\n+    @Test(.serialized, arguments: [false, true])\n+    func elevenLabsRequestsUseConfiguredEndpoint(configuredVoice: Bool) async throws {\n+        TalkEndpointURLProtocol.requests.withLock { $0.removeAll() }\n+        try #require(URLProtocol.registerClass(TalkEndpointURLProtocol.self))\n+        defer { URLProtocol.unregisterClass(TalkEndpointURLProtocol.self) }\n+        let received = OSAllocatedUnfairLock(initialState: [String]())\n+        let fixture = try await DashboardHTTPFixture.start(transportResponseHandler: { request in\n+            let target = request.split(separator: \" \").dropFirst().first.map(String.init) ?? \"\"\n+            received.withLock { $0.append(target) }\n+            let voices = target.hasSuffix(\"/voices\")\n+            let body = voices\n+                ? Data(#\"{\"voices\":[{\"voice_id\":\"EXAVITQu4vr4xnSDxMaL\",\"name\":\"Fixture\"}]}\"#.utf8)\n+                : Data(repeating: 0, count: 4800)\n+            let type = voices ? \"application/json\" : \"application/octet-stream\"\n+            let header = \"HTTP/1.1 200 OK\\r\\nContent-Type: \\(type)\\r\\n\" +\n+                \"Content-Length: \\(body.count)\\r\\nConnection: close\\r\\n\\r\\n\"\n+            return .init(data: Data(header.utf8) + body)\n+        })\n+        TalkEndpointURLProtocol.endpoint.withLock { $0 = fixture.url() }\n+        let baseURL = \"https://api.eu.residency.elevenlabs.io/proxy\"\n+        let scenario = TalkReplyWire.Scenario.elevenLabs(baseURL: baseURL, configuredVoice: configuredVoice)\n+        do {\n+            try await withTalkReplyFixture(scenario) { runtime, wire, _ in\n+                await runtime.sendAndSpeak(\"synthetic\")\n+                if !configuredVoice {\n+                    await wire.setElevenLabsEndpoint(\"https://api.eu.residency.elevenlabs.io/changed\")\n+                    await runtime._test_enableForReply()\n+                    await runtime.sendAndSpeak(\"synthetic\")\n+                }\n+            }\n+        } catch {\n+            await fixture.stop()\n+            throw error\n+        }\n+        await fixture.stop()\n+        let targets = received.withLock { $0 }\n+        for target in targets { print(\"TALK_ENDPOINT_HIT \\(fixture.url(target).absoluteString)\") }\n+        let requests = TalkEndpointURLProtocol.requests.withLock { $0 }\n+        #expect(!requests.isEmpty)\n+        #expect(requests.allSatisfy { $0.host == \"api.eu.residency.elevenlabs.io\" })\n+        #expect(targets.contains(\"/proxy/v1/voices\") == !configuredVoice)\n+        #expect(targets.contains { $0.hasPrefix(\"/proxy/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL/stream?\") })\n+        if !configuredVoice {\n+            #expect(targets.contains(\"/changed/v1/voices\"))\n+            #expect(targets.contains { $0.hasPrefix(\"/changed/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL/stream?\") })\n+        }\n+    }\n+\n     @Test func `startup refusal keeps the spoken turn until admitted once`() async throws {\n         try await withTalkReplyFixture(.startupRefusals) { runtime, wire, sink in\n             await runtime.sendAndSpeak(\"synthetic\")\n","ios-tests.patch":"diff --git a/apps/ios/Tests/SettingsHubTests.swift b/apps/ios/Tests/SettingsHubTests.swift\nindex bec1a91d0d9ac..aa5e7f047e17d 100644\n--- a/apps/ios/Tests/SettingsHubTests.swift\n+++ b/apps/ios/Tests/SettingsHubTests.swift\n@@ -1077,11 +1077,19 @@ final class SettingsHubHTTPFixture {\n \n     private let listener: NWListener\n     private let response: Data\n+    private let responseHandler: ((String) -> Data)?\n     private var clients: [UUID: Client] = [:]\n     private var stopped = false\n     private(set) var requestCount = 0\n+    private(set) var requestTargets: [String] = []\n \n-    init(body text: String, status: Int = 200, contentType: String = \"text/html; charset=utf-8\") throws {\n+    init(\n+        body text: String,\n+        status: Int = 200,\n+        contentType: String = \"text/html; charset=utf-8\",\n+        responseHandler: ((String) -> Data)? = nil) throws\n+    {\n+        self.responseHandler = responseHandler\n         let parameters = NWParameters.tcp\n         parameters.requiredLocalEndpoint = .hostPort(host: \"127.0.0.1\", port: .any)\n         self.listener = try NWListener(using: parameters, on: .any)\n@@ -1139,7 +1147,11 @@ final class SettingsHubHTTPFixture {\n                 self.clients[id] = client\n                 if client.request.range(of: Data(\"\\r\\n\\r\\n\".utf8)) != nil {\n                     self.requestCount += 1\n-                    client.connection.send(content: self.response, completion: .contentProcessed { [weak self] _ in\n+                    let request = String(decoding: client.request, as: UTF8.self)\n+                    let target = request.split(separator: \" \").dropFirst().first.map(String.init) ?? \"\"\n+                    self.requestTargets.append(target)\n+                    let response = self.responseHandler?(target) ?? self.response\n+                    client.connection.send(content: response, completion: .contentProcessed { [weak self] _ in\n                         Task { @MainActor [weak self] in self?.close(id) }\n                     })\n                 } else if complete || error != nil || client.request.count >= 8192 {\ndiff --git a/apps/ios/Tests/TalkModeConfigParsingTests.swift b/apps/ios/Tests/TalkModeConfigParsingTests.swift\nindex 0e9ef3b6c389a..741b192180cd3 100644\n--- a/apps/ios/Tests/TalkModeConfigParsingTests.swift\n+++ b/apps/ios/Tests/TalkModeConfigParsingTests.swift\n@@ -1,11 +1,90 @@\n import AVFoundation\n import Foundation\n+import os\n import OpenClawChatUI\n import OpenClawKit\n import Testing\n import XCTest\n @testable import OpenClaw\n \n+private final class TalkEndpointURLProtocol: URLProtocol, @unchecked Sendable {\n+    static let requests = OSAllocatedUnfairLock(initialState: [URL]())\n+    static let endpoint = OSAllocatedUnfairLock<URL?>(initialState: nil)\n+    private let loadTask = OSAllocatedUnfairLock<URLSessionDataTask?>(initialState: nil)\n+\n+    override class func canInit(with request: URLRequest) -> Bool {\n+        request.value(forHTTPHeaderField: \"xi-api-key\") == \"talk-endpoint-fixture\" &&\n+            request.url?.host != \"127.0.0.1\"\n+    }\n+\n+    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }\n+\n+    override func startLoading() {\n+        guard let url = self.request.url,\n+              let endpoint = Self.endpoint.withLock({ $0 }),\n+              var local = URLComponents(url: url, resolvingAgainstBaseURL: false)\n+        else {\n+            self.client?.urlProtocol(self, didFailWithError: URLError(.badURL))\n+            return\n+        }\n+        Self.requests.withLock { $0.append(url) }\n+        print(\"TALK_ENDPOINT_REQUEST \\(url.absoluteString)\")\n+        local.scheme = endpoint.scheme\n+        local.host = endpoint.host\n+        local.port = endpoint.port\n+        guard let localURL = local.url else {\n+            self.client?.urlProtocol(self, didFailWithError: URLError(.badURL))\n+            return\n+        }\n+        var request = self.request\n+        request.url = localURL\n+        let task = URLSession.shared.dataTask(with: request) { [weak self] data, response, error in\n+            guard let self else { return }\n+            if let error {\n+                self.client?.urlProtocol(self, didFailWithError: error)\n+                return\n+            }\n+            guard let response else {\n+                self.client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))\n+                return\n+            }\n+            self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)\n+            if let data { self.client?.urlProtocol(self, didLoad: data) }\n+            self.client?.urlProtocolDidFinishLoading(self)\n+        }\n+        self.loadTask.withLock { $0 = task }\n+        task.resume()\n+    }\n+\n+    override func stopLoading() {\n+        let task = self.loadTask.withLock { value in\n+            let task = value\n+            value = nil\n+            return task\n+        }\n+        task?.cancel()\n+    }\n+}\n+\n+@MainActor\n+private final class TalkEndpointAudioSink: PCMStreamingAudioPlaying, StreamingAudioPlaying {\n+    func play(stream: AsyncThrowingStream<Data, Error>, sampleRate: Double) async -> StreamingPlaybackResult {\n+        await self.play(stream: stream)\n+    }\n+\n+    func play(stream: AsyncThrowingStream<Data, Error>) async -> StreamingPlaybackResult {\n+        do {\n+            var receivedAudio = false\n+            for try await chunk in stream { receivedAudio = receivedAudio || !chunk.isEmpty }\n+            return StreamingPlaybackResult(finished: receivedAudio, interruptedAt: nil)\n+        } catch {\n+            return StreamingPlaybackResult(finished: false, interruptedAt: nil)\n+        }\n+    }\n+\n+    func stop() -> Double? { nil }\n+}\n+\n private actor TalkTurnGateway {\n     private(set) var runTimeoutMs: Int?\n \n@@ -59,6 +138,70 @@ private actor TalkTurnGateway {\n \n @MainActor\n struct TalkModeManagerTests {\n+    @Test(.serialized, arguments: [0, 1, 2])\n+    func elevenLabsRequestsUseConfiguredEndpoint(mode: Int) async throws {\n+        TalkEndpointURLProtocol.requests.withLock { $0.removeAll() }\n+        try #require(URLProtocol.registerClass(TalkEndpointURLProtocol.self))\n+        defer { URLProtocol.unregisterClass(TalkEndpointURLProtocol.self) }\n+        let fixture = try SettingsHubHTTPFixture(body: \"\", responseHandler: { target in\n+            let voices = target.hasSuffix(\"/voices\")\n+            let body = voices\n+                ? Data(#\"{\"voices\":[{\"voice_id\":\"EXAVITQu4vr4xnSDxMaL\",\"name\":\"Fixture\"}]}\"#.utf8)\n+                : Data(repeating: 0, count: 4800)\n+            let type = voices ? \"application/json\" : \"application/octet-stream\"\n+            let header = \"HTTP/1.1 200 OK\\r\\nContent-Type: \\(type)\\r\\n\" +\n+                \"Content-Length: \\(body.count)\\r\\nConnection: close\\r\\n\\r\\n\"\n+            return Data(header.utf8) + body\n+        })\n+        defer { fixture.stop() }\n+        let endpoint = try await fixture.start()\n+        let root = endpoint.deletingLastPathComponent()\n+        TalkEndpointURLProtocol.endpoint.withLock { $0 = root }\n+        let baseURL = \"https://api.eu.residency.elevenlabs.io/proxy\"\n+        var config = [\"apiKey\": \"talk-endpoint-fixture\", \"baseUrl\": baseURL, \"outputFormat\": \"pcm_24000\"]\n+        if mode != 0 { config[\"voiceId\"] = \"EXAVITQu4vr4xnSDxMaL\" }\n+        let manager = TalkModeManager()\n+        let sink = TalkEndpointAudioSink()\n+        manager.pcmPlayer = sink\n+        manager.mp3Player = sink\n+        manager._test_applyLoadedTalkConfig(Self.parse([\n+            \"talk\": [\"resolved\": [\"provider\": \"elevenlabs\", \"config\": config], \"interruptOnSpeech\": false],\n+        ]))\n+        defer { manager._test_stopSpeaking(storeInterruption: false) }\n+        if mode == 2 {\n+            let generation = manager._test_beginIncrementalSpeechOwnership()\n+            _ = await manager._test_handleIncrementalAssistantFinal(\n+                text: \"First sentence. Prefetched remainder without final punctuation\", speechGeneration: generation)\n+        } else {\n+            await manager._test_playAssistant(text: \"Endpoint check.\")\n+        }\n+        if mode == 0 {\n+            config[\"baseUrl\"] = \"https://api.eu.residency.elevenlabs.io/changed\"\n+            manager._test_applyLoadedTalkConfig(Self.parse([\n+                \"talk\": [\"resolved\": [\"provider\": \"elevenlabs\", \"config\": config], \"interruptOnSpeech\": false],\n+            ]))\n+            await manager._test_playAssistant(text: \"Changed endpoint.\")\n+        }\n+        let origin = root.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: \"/\"))\n+        for target in fixture.requestTargets { print(\"TALK_ENDPOINT_HIT \\(origin)\\(target)\") }\n+        let requests = TalkEndpointURLProtocol.requests.withLock { $0 }\n+        #expect(!requests.isEmpty)\n+        #expect(requests.allSatisfy { $0.host == \"api.eu.residency.elevenlabs.io\" })\n+        #expect(fixture.requestTargets.contains(\"/proxy/v1/voices\") == (mode == 0))\n+        #expect(fixture.requestTargets.contains {\n+            $0.hasPrefix(\"/proxy/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL/stream?\")\n+        })\n+        if mode == 2 {\n+            #expect(fixture.requestTargets.contains { $0.contains(\"output_format=mp3_44100_128\") })\n+        }\n+        if mode == 0 {\n+            #expect(fixture.requestTargets.contains(\"/changed/v1/voices\"))\n+            #expect(fixture.requestTargets.contains {\n+                $0.hasPrefix(\"/changed/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL/stream?\")\n+            })\n+        }\n+    }\n+\n     @Test func `recording sessions preserve system keyboard feedback`() throws {\n         let session = AVAudioSession.sharedInstance()\n         let previousSetting = session.allowHapticsAndSystemSoundsDuringRecording\n","shared-tests.patch":"diff --git a/apps/shared/OpenClawKit/Tests/OpenClawKitTests/ElevenLabsTTSValidationTests.swift b/apps/shared/OpenClawKit/Tests/OpenClawKitTests/ElevenLabsTTSValidationTests.swift\nindex 92c1dc4ea34fe..ed9cacea5983f 100644\n--- a/apps/shared/OpenClawKit/Tests/OpenClawKitTests/ElevenLabsTTSValidationTests.swift\n+++ b/apps/shared/OpenClawKit/Tests/OpenClawKitTests/ElevenLabsTTSValidationTests.swift\n@@ -3,6 +3,21 @@ import XCTest\n @testable import OpenClawKit\n \n final class ElevenLabsTTSValidationTests: XCTestCase {\n+    func testTalkEndpointDefaultsAndInvalidExplicitURLs() throws {\n+        for value in [nil, \"\", \"  \"] as [String?] {\n+            XCTAssertEqual(\n+                try ElevenLabsTTSClient(apiKey: \"fixture\", talkBaseUrl: value).baseUrl,\n+                ElevenLabsTTSClient(apiKey: \"fixture\").baseUrl)\n+        }\n+        XCTAssertEqual(\n+            try ElevenLabsTTSClient(\n+                apiKey: \"fixture\", talkBaseUrl: \" https://api.eu.residency.elevenlabs.io/proxy/ \").baseUrl.absoluteString,\n+            \"https://api.eu.residency.elevenlabs.io/proxy/\")\n+        for value in [\"relative/path\", \"file:///private/audio\", \"https://\"] {\n+            XCTAssertThrowsError(try ElevenLabsTTSClient(apiKey: \"fixture\", talkBaseUrl: value))\n+        }\n+    }\n+\n     func testValidatedOutputFormatAllowsOnlyMp3Presets() {\n         XCTAssertEqual(ElevenLabsTTSClient.validatedOutputFormat(\"mp3_44100_128\"), \"mp3_44100_128\")\n         XCTAssertEqual(ElevenLabsTTSClient.validatedOutputFormat(\"pcm_16000\"), \"pcm_16000\")\n"}
TIMEOUT = 5400


def digest(data):
    return hashlib.sha256(data.encode()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--repo", default=".")
    parser.add_argument("--output")
    parser.add_argument("--disposable-mac", action="store_true")
    parser.add_argument("--ios", action="store_true")
    parser.add_argument("--keep-worktrees", action="store_true")
    parser.add_argument("--inspect", action="store_true")
    args = parser.parse_args()
    repo = pathlib.Path(args.repo).resolve()
    out = pathlib.Path(args.output).resolve() if args.output else repo / ".openclaw/tmp" / ("talk-endpoint-" + time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()))
    out.mkdir(parents=True, exist_ok=False)
    print("Evidence directory:", out, flush=True)
    manifest = {"base": BASE, "patches": {name: digest(data) for name, data in PATCHES.items()}}
    for name, data in PATCHES.items():
        (out / name).write_text(data)
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    if args.inspect:
        print(json.dumps(manifest, indent=2))
        return 0
    if sys.platform != "darwin" or not args.disposable_mac:
        raise SystemExit("Run only on a disposable Mac with --disposable-mac. Separate HOME alone does not isolate macOS services; see docs/platforms/mac/dev-setup.md#run-native-tests-safely.")
    for tool in ["git", "swift", "xcodebuild", "pnpm", "node", "sandbox-exec"]:
        if shutil.which(tool) is None:
            raise SystemExit("Missing prerequisite: " + tool)

    records = []
    worktrees = []
    homes = []
    simulators = []
    results = {"base": BASE, "patches": manifest["patches"], "lanes": {}, "cleanup": [], "iosRequested": args.ios}

    def run(command, cwd, name, env=None, timeout=TIMEOUT, check=True):
        log = out / (name + ".log")
        print(name + ": " + shlex.join(command), flush=True)
        started = time.monotonic()
        with log.open("w") as handle:
            child = subprocess.Popen(command, cwd=cwd, env=env, stdout=handle, stderr=subprocess.STDOUT, start_new_session=True)
            try:
                code = child.wait(timeout=timeout)
            except (subprocess.TimeoutExpired, KeyboardInterrupt):
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
                raise RuntimeError(name + " interrupted or timed out; not test proof")
        record = {"name": name, "command": command, "exitCode": code, "seconds": round(time.monotonic() - started, 3), "log": log.name}
        records.append(record)
        (out / "commands.json").write_text(json.dumps(records, indent=2) + "\n")
        print(name + ": exit " + str(code) + "; " + str(log), flush=True)
        if code and check:
            raise RuntimeError(name + " failed before the next stage; see " + str(log))
        return code, log.read_text(errors="replace")

    def clean_env(label):
        home = out / ("home-" + label)
        home.mkdir()
        homes.append(home)
        state = home / ".openclaw"
        state.mkdir()
        (state / "openclaw.json").write_text("{}\n")
        allowed = ["PATH", "LANG", "LC_ALL", "DEVELOPER_DIR", "TMPDIR", "TMP", "TEMP"]
        env = {key: os.environ[key] for key in allowed if key in os.environ}
        env.update({"HOME": str(home), "CFFIXED_USER_HOME": str(home), "CI": "true", "OPENCLAW_PROFILE": "talk-endpoint-" + label, "OPENCLAW_STATE_DIR": str(state), "OPENCLAW_CONFIG_PATH": str(state / "openclaw.json")})
        original_home = pathlib.Path(os.environ["HOME"])
        for key, default in [("RUSTUP_HOME", ".rustup"), ("CARGO_HOME", ".cargo")]:
            env[key] = os.environ.get(key, str(original_home / default))
        return env

    def classify(label, platform, code, text):
        observed = [{"disposition": kind.lower(), "url": url} for kind, url in re.findall(r"TALK_ENDPOINT_(HIT|REQUEST)\s+(\S+)", text)]
        (out / (platform + "-" + label + "-requests.json")).write_text(json.dumps(observed, indent=2) + "\n")
        intended = [urlsplit(item["url"]) for item in observed if item["disposition"] == "request"]
        hits = [urlsplit(item["url"]) for item in observed if item["disposition"] == "hit"]
        completed = bool(re.search(r"Test run with .* (passed|failed)|Executed \d+ tests|TEST (SUCCEEDED|FAILED)", text))
        if label == "main":
            correct = code != 0 and completed and bool(hits) and any(u.hostname == "api.elevenlabs.io" and u.path == "/v1/voices" for u in intended) and any(u.hostname == "api.elevenlabs.io" and "/v1/text-to-speech/" in u.path for u in intended)
            verdict = "RED_CONFIRMED" if correct else "NOT_PROVEN"
        else:
            correct = code == 0 and completed and bool(intended) and all(u.hostname == "api.eu.residency.elevenlabs.io" for u in intended) and all(u.hostname == "127.0.0.1" for u in hits) and any(u.path == "/proxy/v1/voices" for u in hits) and any(u.path.startswith("/proxy/v1/text-to-speech/") for u in hits) and any(u.path == "/changed/v1/voices" for u in hits)
            if platform == "ios":
                correct = correct and any("output_format=mp3_44100_128" in u.query for u in hits)
            verdict = "GREEN_CONFIRMED" if correct else "NOT_PROVEN"
        return {"verdict": verdict, "exitCode": code, "requests": observed}

    try:
        _, version = run(["xcodebuild", "-version"], repo, "xcode-version", timeout=30)
        match = re.search(r"Xcode (\d+)\.(\d+)", version)
        if not match or tuple(map(int, match.groups())) < (26, 4):
            raise RuntimeError("Xcode 26.4+ is required; no tests executed")
        _, swift = run(["swift", "--version"], repo, "swift-version", timeout=30)
        match = re.search(r"Swift version (\d+)\.(\d+)", swift)
        if not match or tuple(map(int, match.groups())) < (6, 3):
            raise RuntimeError("Swift 6.3+ is required; no tests executed")
        _, os_version = run(["sw_vers", "-productVersion"], repo, "macos-version", timeout=30)
        if tuple(map(int, os_version.strip().split(".")[:2])) < (26, 2):
            raise RuntimeError("macOS 26.2+ is required by the actual app")
        run(["git", "rev-parse", "--show-toplevel"], repo, "repository", timeout=30)
        exists, _ = run(["git", "cat-file", "-e", BASE + "^{commit}"], repo, "base-present", timeout=30, check=False)
        if exists:
            run(["git", "fetch", "--no-tags", "--no-write-fetch-head", "https://github.com/openclaw/openclaw.git", BASE], repo, "fetch-base")
        network = out / "loopback-only.sb"
        network.write_text('(version 1)\n(allow default)\n(deny network-outbound)\n(allow network-outbound (remote ip "localhost:*"))\n')
        ios_ready = True
        if args.ios:
            xcode = re.search(r"Xcode (\d+)\.(\d+)", version)
            ios_ready = bool(xcode and tuple(map(int, xcode.groups())) >= (27, 1))
            ios_ready = ios_ready and all(shutil.which(tool) for tool in ["xcodegen", "rustup", "cargo", "swiftformat", "swiftlint"])
            if not ios_ready:
                results["iosSetup"] = "BLOCKED: iOS requires Xcode 27.1+, simulator runtime, xcodegen, pinned Swift tools and Watch Rust prerequisites"
        else:
            results["iosSetup"] = "NOT_RUN: pass --ios on an iOS-qualified Mac"

        for label in ["main", "fix"]:
            tree = out / label
            env = clean_env(label)
            try:
                run(["git", "worktree", "add", "--detach", str(tree), BASE], repo, label + "-worktree")
                worktrees.append(tree)
                patches = ["macos-tests.patch", "ios-tests.patch"]
                if label == "fix":
                    patches += ["source.patch", "shared-tests.patch"]
                for patch in patches:
                    run(["git", "apply", "--check", str(out / patch)], tree, label + "-check-" + patch, timeout=30)
                    run(["git", "apply", str(out / patch)], tree, label + "-apply-" + patch, timeout=30)
                run(["git", "diff", "--check"], tree, label + "-whitespace", timeout=30)
                run(["git", "diff", "--binary"], tree, label + "-actual-diff", timeout=30)
                run(["pnpm", "install", "--frozen-lockfile"], tree, label + "-dependencies", env=env)
                run(["node", "scripts/prepare-apple-mermaid.mjs"], tree, label + "-native-assets", env=env)
                run(["swift", "build", "--package-path", "apps/macos", "--build-system", "native", "--build-tests"], tree, label + "-macos-build", env=env)
                command = ["sandbox-exec", "-f", str(network), "swift", "test", "--package-path", "apps/macos", "--build-system", "native", "--skip-build", "--filter", "elevenLabsRequestsUseConfiguredEndpoint"]
                code, text = run(command, tree, label + "-macos-test", env=env, timeout=600, check=False)
                results["lanes"]["macos-" + label] = classify(label, "macos", code, text)
                if label == "fix":
                    run(["swift", "build", "--package-path", "apps/shared/OpenClawKit", "--build-tests"], tree, "shared-build", env=env)
                    code, text = run(["sandbox-exec", "-f", str(network), "swift", "test", "--package-path", "apps/shared/OpenClawKit", "--skip-build", "--filter", "ElevenLabsTTSValidationTests"], tree, "shared-test", env=env, timeout=600, check=False)
                    results["lanes"]["shared-fix"] = {"exitCode": code, "verdict": "PASSED" if code == 0 and "testTalkEndpointDefaultsAndInvalidExplicitURLs" in text else "NOT_PROVEN"}
                if args.ios and ios_ready:
                    try:
                        run(["scripts/check-swift-tools.sh"], tree, label + "-swift-tools", env=env, timeout=30)
                        _, runtimes_json = run(["xcrun", "simctl", "list", "runtimes", "--json"], tree, label + "-runtimes", env=env, timeout=30)
                        runtimes = [r for r in json.loads(runtimes_json)["runtimes"] if r.get("isAvailable") and r.get("name", "").startswith("iOS ")]
                        if not runtimes:
                            raise RuntimeError("No available iOS simulator runtime")
                        runtime = sorted(runtimes, key=lambda r: tuple(map(int, r["version"].split("."))))[-1]
                        _, types_json = run(["xcrun", "simctl", "list", "devicetypes", "--json"], tree, label + "-device-types", env=env, timeout=30)
                        types = [t for t in json.loads(types_json)["devicetypes"] if t["name"] == "iPhone 17"]
                        if not types:
                            raise RuntimeError("iPhone 17 simulator device type missing")
                        _, created = run(["xcrun", "simctl", "create", "talk-endpoint-" + label + "-" + out.name, types[0]["identifier"], runtime["identifier"]], tree, label + "-create-simulator", env=env, timeout=60)
                        sim = created.strip()
                        simulators.append((sim, env))
                        ios_env = dict(env, IOS_SIM=sim)
                        code, text = run(["pnpm", "ios:test", "OpenClawTests/TalkModeManagerTests/elevenLabsRequestsUseConfiguredEndpoint"], tree, label + "-ios-test", env=ios_env, check=False)
                        evidence = tree / "apps/ios/build/TestResults"
                        if evidence.exists():
                            shutil.copytree(evidence, out / (label + "-ios-results"))
                            text += "\n" + "\n".join(p.read_text(errors="replace") for p in evidence.glob("*.log"))
                        results["lanes"]["ios-" + label] = classify(label, "ios", code, text)
                    except Exception as error:
                        results["lanes"]["ios-" + label] = {"verdict": "SETUP_FAILED", "error": str(error)}
            except Exception as error:
                results["lanes"].setdefault("macos-" + label, {"verdict": "SETUP_FAILED", "error": str(error)})
                results.setdefault("errors", []).append(label + ": " + str(error))
    except Exception as error:
        results.setdefault("errors", []).append(str(error))
    finally:
        for sim, sim_env in simulators:
            try:
                run(["xcrun", "simctl", "shutdown", sim], repo, "shutdown-" + sim, env=sim_env, timeout=60, check=False)
                run(["xcrun", "simctl", "delete", sim], repo, "delete-" + sim, env=sim_env, timeout=60)
                results["cleanup"].append("Deleted owned simulator " + sim)
            except Exception as error:
                results["cleanup"].append("FAILED: " + str(error))
        if args.keep_worktrees:
            results["cleanup"].append("Owned worktrees/homes retained by --keep-worktrees")
        else:
            for tree in worktrees:
                try:
                    run(["git", "worktree", "remove", "--force", str(tree)], repo, "remove-" + tree.name, timeout=180)
                    results["cleanup"].append("Removed owned worktree " + str(tree))
                except Exception as error:
                    results["cleanup"].append("FAILED: " + str(error))
            for home in homes:
                try:
                    shutil.rmtree(home)
                except Exception as error:
                    results["cleanup"].append("FAILED: " + str(error))
        expected = {"macos-main": "RED_CONFIRMED", "macos-fix": "GREEN_CONFIRMED", "shared-fix": "PASSED"}
        if args.ios:
            expected.update({"ios-main": "RED_CONFIRMED", "ios-fix": "GREEN_CONFIRMED"})
        passed = all(results["lanes"].get(key, {}).get("verdict") == value for key, value in expected.items())
        passed = passed and not results.get("errors") and not any(x.startswith("FAILED:") for x in results["cleanup"])
        results["comparisonPassed"] = passed
        (out / "results.json").write_text(json.dumps(results, indent=2) + "\n")
        print(json.dumps(results, indent=2), flush=True)
    return 0 if results["comparisonPassed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
