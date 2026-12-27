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
            try await self.picture(url)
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
        #expect(self.reader.entries[pr.url]?.checksRead == .failed(failure))
        #expect(self.reader.failures.isEmpty)
        self.transport.overview = fail
        await self.load(pr, after: 31)
        #expect(self.reader.failures[pr.url] == failure)
        #expect(self.reader.entries[pr.url]?.pullRequest?.title == "Notes 42")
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
}
