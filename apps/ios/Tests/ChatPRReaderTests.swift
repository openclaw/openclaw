import Foundation
import OpenClawKit
import OpenClawProtocol
import Testing
import UIKit
@testable import OpenClawChatUI

@MainActor
struct ChatPRReaderTests {
    private final class Transport: ChatPRReaderTransport, @unchecked Sendable {
        var refreshes: [Bool] = []
        var checkRefreshes: [Bool] = []
        var pictureCalls = 0
        var overview: @Sendable (String) async throws -> Data? = { Transport.overview($0) }
        var checks: @Sendable (String) async throws -> Data? = { Transport.checks($0) }
        var picture: @Sendable (String) async throws -> Data? = { _ in nil }

        static func overview(_ url: String, state: String = "Open", revision: String = "a1") -> Data {
            Data("""
            {"url":"\(url)","title":"Notes \(url.suffix(2))","author":"molty","revision":"\(revision)",
             "badge":{"label":"\(state)"}}
            """.utf8)
        }

        static func checks(_ url: String) -> Data {
            Data(#"{"url":"\#(url)","checks":{"total":1,"items":[{"name":"build","state":"success"}]}}"#.utf8)
        }

        func pullRequestOverview(url: String, sessionKey _: String, refresh: Bool) async throws -> Data? {
            self.refreshes.append(refresh)
            return try await self.overview(url)
        }

        func pullRequestChecks(url: String, sessionKey _: String, refresh: Bool) async throws -> Data? {
            self.checkRefreshes.append(refresh)
            return try await self.checks(url)
        }

        func pullRequestAuthorImage(url: String, sessionKey _: String) async throws -> Data? {
            self.pictureCalls += 1
            return try await self.picture(url)
        }
    }

    private let reader = ChatPRReader()
    private let transport = Transport()

    private func pull(_ number: Int) throws -> ChatActivityPullRequest {
        try #require(ChatActivityPullRequest.unlinked(id: "example/notes#\(number)"))
    }

    private func load(_ pr: ChatActivityPullRequest, after seconds: Int = 0, retry: Bool = false) async {
        await self.reader.load(
            pr, sessionKey: "main", transport: self.transport, retry: retry, now: .now + .seconds(seconds))
    }

    @Test(.testWaitLimit) func `details arrive before the picture and the checks`() async throws {
        let pr = try self.pull(42)
        let requested = AsyncTestGate()
        let release = AsyncTestGate()
        let pictureRelease = AsyncTestGate()
        let png = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).pngData { _ in }.base64EncodedString()
        self.transport.checks = { url in
            requested.open()
            await release.wait()
            return Transport.checks(url)
        }
        self.transport.picture = { url in
            await pictureRelease.wait()
            return Data(#"{"url":"\#(url)","author":"molty","imageUrl":"data:image/png;base64,\#(png)"}"#.utf8)
        }
        let task = Task { await self.load(pr) }
        await requested.wait()
        let first = try #require(self.reader.entries[pr.url])
        #expect(first.pullRequest?.title == "Notes 42")
        #expect(first.checksRead == .loading && first.image == nil)

        release.open()
        while self.reader.entries[pr.url]?.checksRead == .loading {
            await Task.yield()
        }
        #expect(self.reader.entries[pr.url]?.pullRequest?.details?.checks?.passed == 1)
        #expect(self.reader.entries[pr.url]?.image == nil)
        pictureRelease.open()
        await task.value
        #expect(self.reader.entries[pr.url]?.image != nil)
        #expect(self.reader.entries[pr.url]?.pullRequest?.details?.checks?.passed == 1)
    }

    @Test(arguments: [
        nil,
        #""checks":{"state":"unavailable","total":0,"items":[]}"#,
        #""checks":{"state":"unavailable","truncated":true,"total":1,"items":[{"name":"cla","state":"success"}]}"#,
        #""revision":"b2","checks":{"total":1,"items":[{"name":"build","state":"success"}]}"#,
    ]) func `unusable checks leave the details in place`(fields: String?) async throws {
        let pr = try self.pull(42)
        self.transport.checks = { url in
            guard let fields else { throw URLError(.timedOut) }
            return Data(#"{"url":"\#(url)",\#(fields)}"#.utf8)
        }
        await self.load(pr)
        #expect(self.reader.entries[pr.url]?.checksRead == .failed(.unreachable))
        #expect(self.reader.entries[pr.url]?.pullRequest?.details?.state == "open")
        #expect(self.reader.entries[pr.url]?.pullRequest?.details?.checks == nil)
        #expect(self.reader.failures.isEmpty)

        self.transport.checks = { Transport.checks($0) }
        await self.load(pr, retry: true)
        #expect(self.reader.entries[pr.url]?.checksRead == .settled)
        #expect(self.transport.refreshes == [false] && self.transport.checkRefreshes == [false, true])
    }

    @Test(.testWaitLimit, arguments: ["a1", "b2"])
    func `reopening shows the last details and reads them again`(revision: String) async throws {
        let pr = try self.pull(42)
        await self.load(pr)
        self.transport.overview = { _ in throw URLError(.badServerResponse) }
        await self.load(pr, after: 20)
        #expect(self.reader.failures.isEmpty)

        let requested = AsyncTestGate()
        let release = AsyncTestGate()
        let checksRequested = AsyncTestGate()
        let checksRelease = AsyncTestGate()
        self.transport.overview = { url in
            requested.open()
            await release.wait()
            return Transport.overview(url, state: "Draft", revision: revision)
        }
        self.transport.checks = { url in
            checksRequested.open()
            await checksRelease.wait()
            return Transport.checks(url)
        }
        let task = Task { await self.load(pr, after: 31) }
        await requested.wait()
        #expect(self.reader.reading[pr.url] != nil)
        #expect(self.reader.entries[pr.url]?.pullRequest?.details?.state == "open")
        release.open()
        await checksRequested.wait()
        let entry = try #require(self.reader.entries[pr.url])
        #expect(self.reader.reading.isEmpty)
        #expect(entry.pullRequest?.details?.state == "draft" && entry.checksRead == .loading)
        #expect(entry.pullRequest?.details?.checks?.passed == (revision == "a1" ? 1 : nil))
        checksRelease.open()
        await task.value
        #expect(self.transport.refreshes == [false, true])
    }

    @Test(.testWaitLimit) func `retrying checks after a push reads the pull request again`() async throws {
        let pr = try self.pull(42)
        self.transport.checks = { _ in throw URLError(.timedOut) }
        self.transport.picture = { _ in
            try await Task.sleep(for: .seconds(3600))
            return nil
        }
        let first = Task { await self.load(pr) }
        while self.reader.entries[pr.url]?.checksRead != .failed(.unreachable) {
            await Task.yield()
        }
        first.cancel()
        await first.value
        self.transport.overview = { [transport = self.transport] url in
            transport.picture = { _ in nil }
            return Transport.overview(url, state: "Draft", revision: "b2")
        }
        self.transport.checks = { url in
            let checks = #"{"total":1,"items":[{"name":"build","state":"success"}]}"#
            return Data(#"{"url":"\#(url)","revision":"b2","checks":\#(checks)}"#.utf8)
        }
        await self.load(pr, retry: true)
        let entry = try #require(self.reader.entries[pr.url])
        #expect(entry.pullRequest?.details?.state == "draft" && entry.checksRead == .settled)
        #expect(entry.pullRequest?.details?.checks?.passed == 1)
        #expect(self.transport.refreshes == [false, true])
    }

    @Test func `a long list of checks stays when GitHub returns part of it`() async throws {
        let pr = try self.pull(42)
        self.transport.checks = { url in
            Data("""
            {"url":"\(url)","revision":"a1","checks":{"state":"unavailable","truncated":true,"total":260,
             "items":[{"name":"build","state":"success"}]}}
            """.utf8)
        }
        await self.load(pr)
        #expect(self.reader.entries[pr.url]?.checksRead == .settled)
        #expect(self.reader.entries[pr.url]?.pullRequest?.details?.checks?.passed == 1)
    }

    @Test(arguments: [
        (nil, nil, nil, ChatPRReader.Failure.unreachable),
        (true, 630_000, nil, .rateLimited(minutes: 11)),
        (true, 1000, "gateway-restarting", .unreachable),
        (false, nil, nil, .refused("Reconnect the GitHub identity in Settings.")),
    ]) func `a failed read keeps the last details and says why`(
        retryable: Bool?,
        retryAfterMs: Int?,
        reason: String?,
        failure: ChatPRReader.Failure) async throws
    {
        let pr = try self.pull(42)
        let fail: @Sendable (String) async throws -> Data? = { _ in
            throw GatewayResponseError(
                method: "github.detail",
                code: "UNAVAILABLE",
                message: "Reconnect the GitHub identity in Settings.",
                details: [
                    "retryAfterMs": retryAfterMs.map { AnyCodable($0) },
                    "reason": reason.map { AnyCodable($0) },
                ].compactMapValues(\.self),
                retryable: retryable)
        }
        self.transport.checks = fail
        await self.load(pr)
        if failure.canRetry {
            #expect(self.reader.entries[pr.url]?.checksRead == .failed(failure))
            #expect(self.reader.failures.isEmpty)
        } else {
            #expect(self.reader.entries[pr.url] == nil)
            #expect(self.reader.failures[pr.url] == failure)
        }
        self.transport.overview = fail
        await self.load(pr, after: 31)
        #expect(self.reader.failures[pr.url] == failure)
        if failure.canRetry {
            #expect(self.reader.entries[pr.url]?.pullRequest?.title == "Notes 42")
        } else {
            #expect(self.reader.entries[pr.url] == nil)
        }
    }

    @Test(.testWaitLimit) func `reopening soon reads only what was still missing`() async throws {
        let pr = try self.pull(42)
        let requested = AsyncTestGate()
        let release = AsyncTestGate()
        self.transport.checks = { url in
            requested.open()
            await release.wait()
            return Transport.checks(url)
        }
        let task = Task { await self.load(pr) }
        await requested.wait()
        task.cancel()
        release.open()
        await task.value
        #expect(self.reader.entries[pr.url]?.checksRead == .loading)

        await self.load(pr, after: 5)
        #expect(self.reader.entries[pr.url]?.checksRead == .settled)
        #expect(self.transport.refreshes == [false] && self.transport.checkRefreshes == [false, false])
    }

    @Test(.testWaitLimit) func `closing a sheet stops its read and leaves the next one alone`() async throws {
        let first = try self.pull(41)
        let second = try self.pull(42)
        let requested = AsyncTestGate()
        let release = AsyncTestGate()
        self.transport.overview = { url in
            if url == first.url {
                requested.open()
                await release.wait()
            }
            return Transport.overview(url)
        }
        let task = Task { await self.load(first) }
        await requested.wait()
        task.cancel()
        await self.load(second)
        release.open()
        await task.value
        #expect(self.reader.entries.keys.sorted() == [second.url])
        #expect(self.reader.entries[second.url]?.pullRequest?.title == "Notes 42")
        #expect(self.reader.reading.isEmpty && self.reader.failures.isEmpty)
    }

    @Test(.testWaitLimit) func `a read from before an account change is dropped`() async throws {
        let pr = try self.pull(42)
        let requested = AsyncTestGate()
        let release = AsyncTestGate()
        self.transport.overview = { url in
            requested.open()
            await release.wait()
            return Transport.overview(url)
        }
        let generation = self.reader.generation
        let task = Task { await self.load(pr) }
        await requested.wait()
        self.reader.invalidate()
        #expect(self.reader.generation != generation)
        release.open()
        await task.value
        #expect(self.reader.entries.isEmpty)
    }

    @Test(.testWaitLimit) func `disk cache reopens across restarts and respects revocation`() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("pr-cache-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let databases = try OpenClawClientDatabases(directoryURL: dir)
        let store = databases.store(gatewayID: "gw-1")
        let diskA = ChatPRReader.DiskCache.sqlite(store: store, credentialBinding: "cred-a", profileID: "user-1")
        let diskB = ChatPRReader.DiskCache.sqlite(store: store, credentialBinding: "cred-b", profileID: "user-1")
        let pr = try self.pull(77)
        let png = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).pngData { _ in }.base64EncodedString()
        let bigBody = String(repeating: "x", count: 4000)
        self.transport.overview = { url in
            Data("""
            {"url":"\(url)","title":"Persisted PR","author":"molty","revision":"r1","body":"\(bigBody)",
             "imageUrl":"data:image/png;base64,\(png)","badge":{"label":"Open"}}
            """.utf8)
        }
        await self.reader.load(pr, sessionKey: "main", transport: self.transport, diskCache: diskA)
        for _ in 0..<50
            where store.cachedPullRequest(url: pr.url, credentialBinding: "cred-a", profileID: "user-1") == nil
        {
            try await Task.sleep(for: .milliseconds(10))
        }
        let saved = try #require(store.cachedPullRequest(url: pr.url, credentialBinding: "cred-a", profileID: "user-1"))
        #expect(saved.document.count < 1000)
        #expect(saved.avatarData != nil)
        #expect(store.cachedPullRequest(url: pr.url, credentialBinding: "cred-b", profileID: "user-1") == nil)

        let coldReaderB = ChatPRReader()
        #expect(!coldReaderB.hydrateFromDisk(pr, diskCache: diskB))
        let coldReaderA = ChatPRReader()
        #expect(coldReaderA.hydrateFromDisk(pr, diskCache: diskA))
        #expect(coldReaderA.entries[pr.url]?.pullRequest?.title == "Persisted PR")
        #expect(coldReaderA.entries[pr.url]?.image != nil)

        self.transport.overview = { _ in
            throw GatewayResponseError(
                method: "github.detail",
                code: "UNAVAILABLE",
                message: "GitHub item is unavailable or not public (HTTP 404).",
                details: [:],
                retryable: false)
        }
        await coldReaderA.load(pr, sessionKey: "main", transport: self.transport, diskCache: diskA)
        #expect(coldReaderA.entries[pr.url] == nil)
        #expect(store.cachedPullRequest(url: pr.url, credentialBinding: "cred-a", profileID: "user-1") == nil)

        await store.storePullRequest(saved, credentialBinding: "cred-a", profileID: "user-1")
        #expect(store.cachedPullRequest(url: pr.url, credentialBinding: "cred-a", profileID: "user-1") != nil)
        _ = try await databases.clearGatewayCache()
        #expect(store.cachedPullRequest(url: pr.url, credentialBinding: "cred-a", profileID: "user-1") == nil)
    }

    @Test(.testWaitLimit) func `concurrent sheet openings coalesce into one overview read`() async throws {
        let pr = try self.pull(88)
        let started = AsyncTestGate()
        let release = AsyncTestGate()
        self.transport.overview = { url in
            started.open()
            await release.wait()
            return Transport.overview(url)
        }
        let first = Task { await self.reader.loadOrJoin(pr, sessionKey: "main", transport: self.transport) }
        await started.wait()
        let second = Task { await self.reader.loadOrJoin(pr, sessionKey: "main", transport: self.transport) }
        release.open()
        await first.value
        await second.value
        #expect(self.transport.refreshes == [false])
        #expect(self.reader.entries[pr.url]?.pullRequest?.title == "Notes 88")
    }

    @Test(.testWaitLimit) func `refused checks evict disk cache and retry keeps newer load`() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("pr-refused-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let databases = try OpenClawClientDatabases(directoryURL: dir)
        let store = databases.store(gatewayID: "gw-1")
        let disk = ChatPRReader.DiskCache.sqlite(store: store, credentialBinding: "cred-a", profileID: "user-1")
        let pr = try self.pull(79)
        self.transport.checks = { _ in
            throw GatewayResponseError(
                method: "github.detail",
                code: "UNAVAILABLE",
                message: "GitHub item is unavailable or not public (HTTP 404).",
                details: [:],
                retryable: false)
        }
        for offset in 0..<25 {
            let candidate = try self.pull(100 + offset)
            await self.reader.loadOrJoin(candidate, sessionKey: "main", transport: self.transport, diskCache: disk)
            #expect(self.reader.entries[candidate.url] == nil)
            #expect(self.reader.failures[candidate.url]?.canRetry == false)
        }
        try await Task.sleep(for: .milliseconds(60))
        let reopened = try OpenClawClientDatabases(directoryURL: dir).store(gatewayID: "gw-1")
        for offset in 0..<25 {
            let url = try self.pull(100 + offset).url
            #expect(store.cachedPullRequest(url: url, credentialBinding: "cred-a", profileID: "user-1") == nil)
            #expect(reopened.cachedPullRequest(url: url, credentialBinding: "cred-a", profileID: "user-1") == nil)
        }

        let firstStarted = AsyncTestGate()
        let firstRelease = AsyncTestGate()
        let secondStarted = AsyncTestGate()
        let secondRelease = AsyncTestGate()
        let transport = self.transport
        let priorRefreshes = transport.refreshes.count
        transport.checks = { Transport.checks($0) }
        transport.overview = { url in
            if transport.refreshes.count == priorRefreshes + 1 {
                firstStarted.open()
                await firstRelease.wait()
            } else {
                secondStarted.open()
                await secondRelease.wait()
            }
            return Transport.overview(url)
        }
        let first = Task { await self.reader.loadOrJoin(pr, sessionKey: "main", transport: self.transport) }
        await firstStarted.wait()
        let retried = Task {
            await self.reader.loadOrJoin(pr, sessionKey: "main", transport: self.transport, retry: true)
        }
        await secondStarted.wait()
        firstRelease.open()
        await first.value
        let joined = Task { await self.reader.loadOrJoin(pr, sessionKey: "main", transport: self.transport) }
        secondRelease.open()
        await retried.value
        await joined.value
        #expect(Array(self.transport.refreshes.dropFirst(priorRefreshes)) == [false, true])
    }

    @Test(.testWaitLimit) func `linked PR with changing details restarts instead of joining stale read`() async throws {
        let url = "https://github.com/example/notes/pull/91"
        func linked(_ passed: Int) throws -> ChatActivityPullRequest {
            let checksJSON =
                #"{"state":"pending","total":9,"passed":\#(passed),"failed":0,"running":\#(9 - passed),"skipped":0}"#
            let checks = try JSONDecoder().decode(
                OpenClawSessionPullRequestSnapshot.Checks.self,
                from: Data(checksJSON.utf8))
            let details = OpenClawSessionPullRequestSnapshot.PullRequest(
                number: 91,
                owner: "example",
                repo: "notes",
                branch: "b",
                title: "Notes",
                url: url,
                state: "open",
                checks: checks)
            return ChatActivityPullRequest(
                number: 91, owner: "example", repo: "notes", url: url, title: "Notes", branch: "b", details: details)
        }
        let prA = try linked(3)
        let prB = try linked(4)
        let started = AsyncTestGate()
        let release = AsyncTestGate()
        let transport = self.transport
        transport.overview = { url in
            if transport.refreshes.count == 1 {
                started.open()
                await release.wait()
            }
            return Transport.overview(url)
        }
        let first = Task { await self.reader.loadOrJoin(prA, sessionKey: "main", transport: self.transport) }
        await started.wait()
        first.cancel()
        let second = Task { await self.reader.loadOrJoin(prB, sessionKey: "main", transport: self.transport) }
        release.open()
        await first.value
        await second.value
        #expect(self.transport.refreshes.count == 2)
        #expect(self.reader.entries[prB.url]?.request.details == prB.details)
    }

    @Test(.testWaitLimit) func `parallel checks carry warm avatar and skip separate preview read`() async throws {
        let pr = try self.pull(94)
        let png = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).pngData { _ in }.base64EncodedString()
        self.transport.checks = { url in
            Data("""
            {"url":"\(url)","author":"molty","revision":"a1","imageUrl":"data:image/png;base64,\(png)",
             "checks":{"total":1,"items":[{"name":"build","state":"success"}]}}
            """.utf8)
        }
        await self.load(pr)
        #expect(self.reader.entries[pr.url]?.image != nil)
        #expect(self.reader.entries[pr.url]?.pullRequest?.details?.checks?.passed == 1)
        #expect(self.transport.pictureCalls == 0)
    }
}
