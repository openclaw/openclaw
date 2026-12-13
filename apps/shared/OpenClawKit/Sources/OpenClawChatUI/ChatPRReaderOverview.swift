#if os(iOS)
import Foundation
import Observation
import UIKit

/// Optional enrichment on opening a PR. The chat subscription stays summary-only.
public protocol ChatPRReaderTransport: Sendable {
    func pullRequestOverview(url: String, sessionKey: String, refresh: Bool) async throws -> Data?
    /// The reader's checks section. The overview leaves checks for a later read.
    func pullRequestChecks(url: String, sessionKey: String) async throws -> Data?
    /// Whether the connected Gateway can read this pull request at all.
    func canReadPullRequest(url: String) async -> Bool
}

extension ChatPRReaderTransport {
    public func pullRequestChecks(url _: String, sessionKey _: String) async throws -> Data? {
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
    struct Checks: Decodable {
        struct Item: Decodable { let name: String
            let state: String
        }

        let items: [Item]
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

/// Owned by one chat presentation, not by the sheet. Closing a sheet releases neither its read nor its result.
@MainActor @Observable
final class ChatPRReader {
    struct Entry {
        let overview: ChatPRReaderOverview
        let details: OpenClawSessionPullRequestSnapshot.PullRequest?
        /// The PR as the reader describes it, for a link to a PR the chat doesn't link.
        let pullRequest: ChatActivityPullRequest?
        let received: ContinuousClock.Instant

        init?(_ data: Data, for pr: ChatActivityPullRequest) {
            guard let overview = ChatPRReaderOverview.decode(data, for: pr.url) else { return nil }
            self.overview = overview
            self.details = pr.details
            self.pullRequest = ChatPRReaderPullRequest.decode(data, for: pr.url)?.pullRequest(for: pr)
            self.received = .now
        }
    }

    private(set) var entries: [String: Entry] = [:]
    /// URLs whose last read failed or returned no overview. A new read clears its URL.
    private(set) var failures: Set<String> = []
    @ObservationIgnored private var reads: [String: (
        details: OpenClawSessionPullRequestSnapshot.PullRequest?, task: Task<Void, Never>)] = [:]

    @discardableResult
    func load(
        _ pr: ChatActivityPullRequest,
        sessionKey: String,
        transport: any ChatPRReaderTransport,
        now: ContinuousClock.Instant = .now) -> Task<Void, Never>?
    {
        let last = self.entries[pr.url]
        if let read = self.reads[pr.url] {
            if read.details == pr.details { return read.task }
            read.task.cancel()
            self.reads[pr.url] = nil
        }
        // The Gateway also keeps a successful overview for five minutes. A changed push wins immediately.
        if let last, last.details == pr.details, now - last.received < .seconds(300) { return nil }
        let changed = last.map { $0.details != pr.details } ?? false
        self.failures.remove(pr.url)
        let task = Task { [weak self] in
            guard !Task.isCancelled else { return }
            defer { if !Task.isCancelled { self?.reads[pr.url] = nil } }
            let data = try? await transport.pullRequestOverview(url: pr.url, sessionKey: sessionKey, refresh: changed)
            guard !Task.isCancelled else { return }
            guard let data, let entry = Entry(data, for: pr) else {
                self?.failures.insert(pr.url)
                return
            }
            if let self {
                if self.entries[pr.url] == nil, self.entries.count >= 16,
                   let oldest = self.entries.min(by: { $0.value.received < $1.value.received })?.key
                { self.entries[oldest] = nil }
                self.entries[pr.url] = entry
            } else {
                return
            }

            guard pr.details == nil, let state = entry.pullRequest?.details?.state,
                  state == "open" || state == "draft",
                  let checks = try? await transport.pullRequestChecks(url: pr.url, sessionKey: sessionKey),
                  !Task.isCancelled, let self, self.entries[pr.url] != nil,
                  let merged = ChatPRReaderPullRequest.merging(checks: checks, into: data, url: pr.url),
                  let updated = Entry(merged, for: pr), updated.pullRequest != nil
            else { return }
            self.entries[pr.url] = updated
        }
        self.reads[pr.url] = (pr.details, task)
        return task
    }

    func invalidate() {
        for read in self.reads.values {
            read.task.cancel()
        }
        self.reads.removeAll()
        self.entries.removeAll()
        self.failures.removeAll()
    }
}
#endif
