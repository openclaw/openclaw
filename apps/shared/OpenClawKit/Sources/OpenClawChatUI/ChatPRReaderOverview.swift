#if os(iOS)
import Foundation
import Observation
import OpenClawKit
import UIKit

/// Optional enrichment on opening a PR. The chat subscription stays summary-only.
public protocol ChatPRReaderTransport: Sendable {
    func pullRequestOverview(url: String, sessionKey: String, refresh: Bool) async throws -> Data?
    /// The reader's checks section. The overview leaves checks for a later read.
    func pullRequestChecks(url: String, sessionKey: String, refresh: Bool) async throws -> Data?
    func pullRequestAuthorImage(url: String, sessionKey: String) async throws -> Data?
    /// Whether the connected Gateway can read this pull request at all.
    func canReadPullRequest(url: String) async -> Bool
}

extension ChatPRReaderTransport {
    public func pullRequestChecks(url _: String, sessionKey _: String, refresh _: Bool) async throws -> Data? {
        nil
    }

    public func pullRequestAuthorImage(url _: String, sessionKey _: String) async throws -> Data? {
        nil
    }

    public func canReadPullRequest(url _: String) async -> Bool {
        true
    }
}

struct ChatPRReaderOverview: Decodable {
    let url: String
    let author: String?
    let createdAt: String?
    let imageUrl: String?
    let revision: String?
    struct Checks: Decodable {
        struct Item: Decodable { let name: String
            let state: String
        }

        let state: String?
        let total: Int?
        let truncated: Bool?
        let items: [Item]

        var isUnavailable: Bool {
            self.items.isEmpty ? self.state == "unavailable" :
                self.truncated == true && self.total ?? 0 <= self.items.count
        }
    }

    let checks: Checks?

    var date: Date? {
        guard let createdAt else { return nil }
        return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(createdAt))
            ?? (try? Date.ISO8601FormatStyle().parse(createdAt))
    }

    var avatar: UIImage? {
        // The GitHub reader returns a bounded inline raster. Never fetch arbitrary image URLs from the phone.
        guard let imageUrl, let comma = imageUrl.firstIndex(of: ","),
              ["data:image/png;base64", "data:image/jpeg;base64", "data:image/webp;base64", "data:image/gif;base64"]
                  .contains(String(imageUrl[..<comma])),
                  let bytes = Data(base64Encoded: String(imageUrl[imageUrl.index(after: comma)...])) else { return nil }
        return UIImage(data: bytes)
    }

    static func decode(_ data: Data, for url: String) -> Self? {
        guard let result = try? JSONDecoder().decode(Self.self, from: data), result.url == url else { return nil }
        return result
    }
}

/// Owned by one chat presentation, not by the sheet. Closing a sheet cancels its reads and keeps what they returned.
@MainActor @Observable
final class ChatPRReader {
    enum Failure: Equatable {
        case unreachable
        case rateLimited(minutes: Int)
        /// Trying again won't help. The Gateway's message names the step that does.
        case refused(String)

        init(_ error: (any Error)?) {
            guard let response = error as? GatewayResponseError else {
                self = .unreachable
                return
            }
            // A restarting Gateway also sends a wait, with a reason. GitHub's limit has none.
            if response.detailsReason == nil, let wait = response.details["retryAfterMs"]?.doubleValue {
                self = .rateLimited(minutes: max(1, Int((wait / 60000).rounded(.up))))
            } else {
                self = response.retryable == false ? .refused(response.message) : .unreachable
            }
        }

        var canRetry: Bool {
            if case .refused = self {
                false
            } else {
                true
            }
        }

        func message(otherwise fallback: String) -> String {
            switch self {
            case let .rateLimited(minutes):
                String(
                    format: String(localized: "GitHub limited requests for now. Try again in about %lld min."), minutes)
            case let .refused(message): message
            case .unreachable: fallback
            }
        }

        var status: String {
            switch self {
            case .rateLimited: "rate-limited"
            case .refused: "refused"
            case .unreachable: "unavailable"
            }
        }
    }

    enum ChecksRead: Equatable {
        case settled
        /// Also the state a closed sheet leaves behind; the next opening resumes the read.
        case loading
        case failed(Failure)
    }

    struct Entry {
        let document: Data
        let overview: ChatPRReaderOverview
        let request: ChatActivityPullRequest
        /// The PR as the reader describes it, for a link to a PR the chat doesn't link.
        let pullRequest: ChatActivityPullRequest?
        let received: ContinuousClock.Instant
        var image: UIImage?
        var needsImage = false
        var checksRead = ChecksRead.settled

        init?(_ data: Data, for pr: ChatActivityPullRequest, received: ContinuousClock.Instant = .now) {
            guard let overview = ChatPRReaderOverview.decode(data, for: pr.url) else { return nil }
            self.document = data
            self.overview = overview
            self.request = pr
            self.pullRequest = ChatPRReaderPullRequest.decode(data, for: pr.url)?.pullRequest(for: pr)
            self.received = received
            self.image = overview.avatar
        }

        var hasChecks: Bool {
            guard self.request.details == nil, let state = self.pullRequest?.details?.state else { return false }
            return state == "open" || state == "draft"
        }

        func merging(checks: Data) -> Self? {
            guard let document = ChatPRReaderPullRequest.merging(
                checks: checks, into: self.document, url: self.request.url),
                var merged = Self(document, for: self.request, received: self.received) else { return nil }
            merged.image = self.image
            merged.needsImage = self.needsImage
            return merged
        }
    }

    private(set) var entries: [String: Entry] = [:]
    /// URLs whose last read failed or returned no overview. A new read clears its URL.
    private(set) var failures: [String: Failure] = [:]
    private(set) var reading: [String: Int] = [:]
    @ObservationIgnored private var readCount = 0
    private(set) var generation = 0
    @ObservationIgnored var linkTitles: [String: String] = [:]

    func load(
        _ pr: ChatActivityPullRequest,
        sessionKey: String,
        transport: any ChatPRReaderTransport,
        retry: Bool = false,
        now: ContinuousClock.Instant = .now) async
    {
        let url = pr.url
        let generation = self.generation
        let last = self.entries[url]
        let changed = last.map { $0.request.details != pr.details } ?? false
        let lifetime: Duration = pr.details == nil ? .seconds(30) : .seconds(300)
        if let last, !changed, self.failures[url] == nil,
           retry ? last.checksRead != .settled : now - last.received < lifetime
        {
            let sameHead = await self.loadRest(
                url,
                sessionKey: sessionKey,
                transport: transport,
                generation: generation,
                refresh: retry || last.checksRead != .loading)
            guard !sameHead, !Task.isCancelled, generation == self.generation else { return }
        }

        self.failures[url] = nil
        self.readCount += 1
        let read = self.readCount
        self.reading[url] = read
        defer { if self.reading[url] == read { self.reading[url] = nil } }
        let result: Result<Data?, any Error>
        do {
            result = try await .success(transport.pullRequestOverview(
                url: url, sessionKey: sessionKey, refresh: last != nil || retry))
        } catch {
            result = .failure(error)
        }
        guard !Task.isCancelled, generation == self.generation else { return }
        self.reading[url] = nil
        guard let data = try? result.get(), var entry = Entry(data, for: pr) else {
            var error: (any Error)?
            if case let .failure(reason) = result { error = reason }
            self.failures[url] = Failure(error)
            return
        }
        if entry.image == nil, last?.overview.author == entry.overview.author { entry.image = last?.image }
        let needsChecks = entry.hasChecks && entry.overview.checks == nil
        if needsChecks {
            if let last, last.hasChecks, let revision = entry.overview.revision, last.overview.revision == revision,
               let merged = entry.merging(checks: last.document) { entry = merged }
            entry.checksRead = .loading
        }
        entry.needsImage = entry.image == nil && entry.overview.author != nil
        self.store(entry, for: url)
        _ = await self.loadRest(
            url, sessionKey: sessionKey, transport: transport, generation: generation, refresh: false)
    }

    /// Reads what the overview left out and hasn't arrived yet. False when the checks belong to another commit.
    private func loadRest(
        _ url: String,
        sessionKey: String,
        transport: any ChatPRReaderTransport,
        generation: Int,
        refresh: Bool) async -> Bool
    {
        guard let entry = self.entries[url] else { return true }
        let needsChecks = entry.checksRead != .settled
        if needsChecks { self.entries[url]?.checksRead = .loading }
        async let image: Void = entry.needsImage
            ? self.loadImage(url, sessionKey: sessionKey, transport: transport, generation: generation) : ()
        async let checks = needsChecks
            ? self.loadChecks(
                url, sessionKey: sessionKey, transport: transport, generation: generation, refresh: refresh) : true
        // The caller reads everything again for a newer commit, so the picture must not hold it back.
        guard await checks || !refresh else { return false }
        await image
        return await checks
    }

    private func loadImage(
        _ url: String, sessionKey: String, transport: any ChatPRReaderTransport, generation: Int) async
    {
        let data = try? await transport.pullRequestAuthorImage(url: url, sessionKey: sessionKey)
        guard !Task.isCancelled, generation == self.generation else { return }
        self.entries[url]?.needsImage = false
        guard let data,
              let profile = ChatPRReaderOverview.decode(data, for: url),
              let author = profile.author, author == self.entries[url]?.overview.author,
              let image = profile.avatar else { return }
        self.entries[url]?.image = image
    }

    private func loadChecks(
        _ url: String,
        sessionKey: String,
        transport: any ChatPRReaderTransport,
        generation: Int,
        refresh: Bool) async -> Bool
    {
        var data: Data?
        var failure = Failure.unreachable
        do {
            data = try await transport.pullRequestChecks(url: url, sessionKey: sessionKey, refresh: refresh)
        } catch {
            failure = Failure(error)
        }
        guard !Task.isCancelled, generation == self.generation, let entry = self.entries[url] else { return true }
        let section = data.flatMap { ChatPRReaderOverview.decode($0, for: url) }
        let sameHead = section?.revision == nil || section?.revision == entry.overview.revision
        guard sameHead, let data, section?.checks?.isUnavailable == false, var merged = entry.merging(checks: data)
        else {
            self.entries[url]?.checksRead = .failed(failure)
            return sameHead
        }
        merged.checksRead = .settled
        self.entries[url] = merged
        return true
    }

    private func store(_ entry: Entry, for url: String) {
        if self.entries[url] == nil, self.entries.count >= 16,
           let oldest = self.entries.min(by: { $0.value.received < $1.value.received })?.key
        { self.entries[oldest] = nil }
        self.entries[url] = entry
    }

    func invalidate() {
        self.generation &+= 1
        self.entries.removeAll()
        self.failures.removeAll()
        self.reading.removeAll()
        self.linkTitles.removeAll()
    }
}
#endif
