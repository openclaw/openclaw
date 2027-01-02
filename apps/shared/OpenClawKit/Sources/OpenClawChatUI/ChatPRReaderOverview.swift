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

    var avatarData: Data? {
        guard let imageUrl, let comma = imageUrl.firstIndex(of: ","),
              ["data:image/png;base64", "data:image/jpeg;base64", "data:image/webp;base64", "data:image/gif;base64"]
                  .contains(String(imageUrl[..<comma]))
        else { return nil }
        return Data(base64Encoded: String(imageUrl[imageUrl.index(after: comma)...]))
    }

    var avatar: UIImage? {
        // The GitHub reader returns a bounded inline raster. Never fetch arbitrary image URLs from the phone.
        self.avatarData.flatMap(UIImage.init(data:))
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

    struct DiskCache: Sendable {
        let read: @Sendable (String) -> OpenClawCachedPullRequest?
        let write: @Sendable (OpenClawCachedPullRequest) async -> Void
        let remove: @Sendable (String) async -> Void

        static func sqlite(
            store: OpenClawChatSQLiteTranscriptCache,
            credentialBinding: String,
            profileID: String?) -> Self
        {
            Self(
                read: { url in
                    store.cachedPullRequest(url: url, credentialBinding: credentialBinding, profileID: profileID)
                },
                write: { entry in
                    await store.storePullRequest(entry, credentialBinding: credentialBinding, profileID: profileID)
                },
                remove: { url in
                    await store.removePullRequest(url: url, credentialBinding: credentialBinding, profileID: profileID)
                })
        }
    }

    struct Entry {
        let document: Data
        let overview: ChatPRReaderOverview
        let request: ChatActivityPullRequest
        /// The PR as the reader describes it, for a link to a PR the chat doesn't link.
        let pullRequest: ChatActivityPullRequest?
        let received: ContinuousClock.Instant
        var image: UIImage?
        var avatarData: Data?
        var needsImage = false
        var fromDisk = false
        var checksRead = ChecksRead.settled

        init?(
            _ data: Data,
            for pr: ChatActivityPullRequest,
            received: ContinuousClock.Instant = .now,
            avatarData: Data? = nil)
        {
            guard let overview = ChatPRReaderOverview.decode(data, for: pr.url) else { return nil }
            let compact = ChatPRReaderPullRequest.compactOverviewData(data, url: pr.url)
            self.document = compact
            self.overview = overview
            self.request = pr
            self.pullRequest = ChatPRReaderPullRequest.decode(compact, for: pr.url)?.pullRequest(for: pr)
            self.received = received
            let bytes = avatarData ?? overview.avatarData
            self.avatarData = bytes
            self.image = bytes.flatMap(UIImage.init(data:))
        }

        var hasChecks: Bool {
            guard self.request.details == nil, let state = self.pullRequest?.details?.state else { return false }
            return state == "open" || state == "draft"
        }

        func merging(checks: Data) -> Self? {
            let section = ChatPRReaderOverview.decode(checks, for: self.request.url)
            let mergedAvatar = self.avatarData
                ?? (section?.author == self.overview.author ? section?.avatarData : nil)
            guard let document = ChatPRReaderPullRequest.merging(
                checks: checks, into: self.document, url: self.request.url),
                var merged = Self(document, for: self.request, received: self.received, avatarData: mergedAvatar)
            else { return nil }
            merged.image = self.image ?? merged.image
            merged.needsImage = merged.image == nil && self.needsImage
            return merged
        }
    }

    private struct InFlightLoad {
        let id: Int
        let generation: Int
        let request: ChatActivityPullRequest
        let task: Task<Void, Never>
    }

    private(set) var entries: [String: Entry] = [:]
    /// URLs whose last read failed or returned no overview. A new read clears its URL.
    private(set) var failures: [String: Failure] = [:]
    private(set) var reading: [String: Int] = [:]
    @ObservationIgnored private var readCount = 0
    @ObservationIgnored private var inFlightLoadID = 0
    @ObservationIgnored private var inFlightLoads: [String: InFlightLoad] = [:]
    @ObservationIgnored private var diskOperationID = 0
    @ObservationIgnored private var diskOperations: [String: (id: Int, task: Task<Void, Never>)] = [:]
    private(set) var generation = 0
    @ObservationIgnored var linkTitles: [String: String] = [:]

    @discardableResult
    func hydrateFromDisk(_ pr: ChatActivityPullRequest, diskCache: DiskCache?) -> Bool {
        let url = pr.url
        if self.entries[url] != nil { return true }
        guard let cached = diskCache?.read(url),
              var entry = Entry(
                  cached.document,
                  for: pr,
                  received: .now - .seconds(31),
                  avatarData: cached.avatarData)
        else { return false }
        entry.needsImage = entry.image == nil && entry.overview.author != nil
        entry.fromDisk = true
        entry.checksRead = .settled
        self.store(entry, for: url)
        return true
    }

    func startLoad(
        _ pr: ChatActivityPullRequest,
        sessionKey: String,
        transport: any ChatPRReaderTransport,
        retry: Bool = false,
        diskCache: DiskCache? = nil)
    {
        _ = self.beginOrJoinLoad(
            pr,
            sessionKey: sessionKey,
            transport: transport,
            retry: retry,
            diskCache: diskCache)
    }

    func loadOrJoin(
        _ pr: ChatActivityPullRequest,
        sessionKey: String,
        transport: any ChatPRReaderTransport,
        retry: Bool = false,
        diskCache: DiskCache? = nil) async
    {
        let task = self.beginOrJoinLoad(
            pr,
            sessionKey: sessionKey,
            transport: transport,
            retry: retry,
            diskCache: diskCache)
        await task.value
    }

    private func beginOrJoinLoad(
        _ pr: ChatActivityPullRequest,
        sessionKey: String,
        transport: any ChatPRReaderTransport,
        retry: Bool,
        diskCache: DiskCache?) -> Task<Void, Never>
    {
        let url = pr.url
        let generation = self.generation
        if !retry, let existing = self.inFlightLoads[url],
           existing.generation == generation,
           existing.request.details == pr.details
        {
            return existing.task
        }
        self.inFlightLoads[url]?.task.cancel()
        self.inFlightLoadID += 1
        let loadID = self.inFlightLoadID
        let task = Task { [weak self] in
            guard let self else { return }
            await self.load(
                pr,
                sessionKey: sessionKey,
                transport: transport,
                retry: retry,
                diskCache: diskCache)
            if self.inFlightLoads[url]?.id == loadID {
                self.inFlightLoads[url] = nil
            }
        }
        self.inFlightLoads[url] = InFlightLoad(id: loadID, generation: generation, request: pr, task: task)
        return task
    }

    func load(
        _ pr: ChatActivityPullRequest,
        sessionKey: String,
        transport: any ChatPRReaderTransport,
        retry: Bool = false,
        now: ContinuousClock.Instant = .now,
        diskCache: DiskCache? = nil) async
    {
        let url = pr.url
        let generation = self.generation
        if self.entries[url] == nil {
            _ = self.hydrateFromDisk(pr, diskCache: diskCache)
        }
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
                refresh: retry || last.checksRead != .loading,
                diskCache: diskCache)
            guard !sameHead, !Task.isCancelled, generation == self.generation else { return }
        }

        self.failures[url] = nil
        self.readCount += 1
        let read = self.readCount
        self.reading[url] = read
        defer { if self.reading[url] == read { self.reading[url] = nil } }
        let overviewRefresh = (last != nil && last?.fromDisk != true) || retry
        let prefetchChecks = pr.details == nil && !overviewRefresh && (last == nil || last?.hasChecks == true)
        let overviewTask = Task {
            try await transport.pullRequestOverview(url: url, sessionKey: sessionKey, refresh: overviewRefresh)
        }
        let checksTask: Task<Data?, any Error>? = prefetchChecks ? Task {
            await Task.yield()
            return try await transport.pullRequestChecks(url: url, sessionKey: sessionKey, refresh: false)
        } : nil
        defer {
            overviewTask.cancel()
            checksTask?.cancel()
        }
        let result: Result<Data?, any Error> = await withTaskCancellationHandler {
            do {
                return try await .success(overviewTask.value)
            } catch {
                return .failure(error)
            }
        } onCancel: {
            overviewTask.cancel()
            checksTask?.cancel()
        }
        guard !Task.isCancelled, generation == self.generation else { return }
        self.reading[url] = nil
        guard let data = try? result.get(), var entry = Entry(data, for: pr) else {
            checksTask?.cancel()
            var error: (any Error)?
            if case let .failure(reason) = result { error = reason }
            let failure = Failure(error)
            self.failures[url] = failure
            if !failure.canRetry {
                self.entries[url] = nil
                await self.removePersisted(url: url, diskCache: diskCache)
            }
            return
        }
        if entry.image == nil, last?.overview.author == entry.overview.author {
            entry.image = last?.image
            entry.avatarData = last?.avatarData
        }
        let needsChecks = entry.hasChecks && entry.overview.checks == nil
        if needsChecks {
            if let last, last.hasChecks, let revision = entry.overview.revision, last.overview.revision == revision,
               let merged = entry.merging(checks: last.document) { entry = merged }
            entry.checksRead = .loading
        } else {
            checksTask?.cancel()
        }
        entry.needsImage = entry.image == nil && entry.overview.author != nil
        self.store(entry, for: url)
        self.persist(entry, url: url, diskCache: diskCache)
        _ = await self.loadRest(
            url,
            sessionKey: sessionKey,
            transport: transport,
            generation: generation,
            refresh: false,
            diskCache: diskCache,
            prefetchedChecks: needsChecks ? checksTask : nil)
    }

    /// Reads what the overview left out and hasn't arrived yet. False when the checks belong to another commit.
    private func loadRest(
        _ url: String,
        sessionKey: String,
        transport: any ChatPRReaderTransport,
        generation: Int,
        refresh: Bool,
        diskCache: DiskCache?,
        prefetchedChecks: Task<Data?, any Error>? = nil) async -> Bool
    {
        guard let entry = self.entries[url] else { return true }
        let needsChecks = entry.checksRead != .settled
        if needsChecks { self.entries[url]?.checksRead = .loading }
        if needsChecks, prefetchedChecks != nil {
            let checks = await self.loadChecks(
                url,
                sessionKey: sessionKey,
                transport: transport,
                generation: generation,
                refresh: refresh,
                diskCache: diskCache,
                prefetchedChecks: prefetchedChecks)
            guard checks || !refresh else { return false }
            if self.entries[url]?.needsImage == true {
                await self.loadImage(
                    url,
                    sessionKey: sessionKey,
                    transport: transport,
                    generation: generation,
                    diskCache: diskCache)
            }
            return checks
        }
        async let image: Void = entry.needsImage
            ? self.loadImage(
                url,
                sessionKey: sessionKey,
                transport: transport,
                generation: generation,
                diskCache: diskCache) : ()
        async let checks = needsChecks
            ? self.loadChecks(
                url,
                sessionKey: sessionKey,
                transport: transport,
                generation: generation,
                refresh: refresh,
                diskCache: diskCache,
                prefetchedChecks: nil) : true
        // The caller reads everything again for a newer commit, so the picture must not hold it back.
        guard await checks || !refresh else { return false }
        await image
        return await checks
    }

    private func loadImage(
        _ url: String,
        sessionKey: String,
        transport: any ChatPRReaderTransport,
        generation: Int,
        diskCache: DiskCache?) async
    {
        let data = try? await transport.pullRequestAuthorImage(url: url, sessionKey: sessionKey)
        guard !Task.isCancelled, generation == self.generation else { return }
        self.entries[url]?.needsImage = false
        guard let data,
              let profile = ChatPRReaderOverview.decode(data, for: url),
              let author = profile.author, author == self.entries[url]?.overview.author,
              let bytes = profile.avatarData,
              let image = UIImage(data: bytes) else { return }
        self.entries[url]?.avatarData = bytes
        self.entries[url]?.image = image
        if let updated = self.entries[url] {
            self.persist(updated, url: url, diskCache: diskCache)
        }
    }

    private func loadChecks(
        _ url: String,
        sessionKey: String,
        transport: any ChatPRReaderTransport,
        generation: Int,
        refresh: Bool,
        diskCache: DiskCache?,
        prefetchedChecks: Task<Data?, any Error>? = nil) async -> Bool
    {
        var data: Data?
        var failure = Failure.unreachable
        do {
            if let prefetchedChecks {
                data = try await withTaskCancellationHandler {
                    try await prefetchedChecks.value
                } onCancel: {
                    prefetchedChecks.cancel()
                }
            } else {
                data = try await transport.pullRequestChecks(url: url, sessionKey: sessionKey, refresh: refresh)
            }
        } catch {
            failure = Failure(error)
        }
        guard !Task.isCancelled, generation == self.generation, let entry = self.entries[url] else { return true }
        let section = data.flatMap { ChatPRReaderOverview.decode($0, for: url) }
        let sameHead = section?.revision == nil || section?.revision == entry.overview.revision
        guard sameHead, let data, section?.checks?.isUnavailable == false, var merged = entry.merging(checks: data)
        else {
            if !failure.canRetry {
                self.failures[url] = failure
                self.entries[url] = nil
                await self.removePersisted(url: url, diskCache: diskCache)
            } else {
                self.entries[url]?.checksRead = .failed(failure)
            }
            return sameHead
        }
        merged.checksRead = .settled
        self.entries[url] = merged
        self.persist(merged, url: url, diskCache: diskCache)
        return true
    }

    private func persist(_ entry: Entry, url: String, diskCache: DiskCache?) {
        guard let diskCache else { return }
        let record = OpenClawCachedPullRequest(
            url: url,
            document: entry.document,
            avatarData: entry.avatarData)
        let previous = self.diskOperations[url]?.task
        self.diskOperationID += 1
        let opID = self.diskOperationID
        let task = Task { [weak self] in
            if let previous { await previous.value }
            guard !Task.isCancelled else { return }
            await diskCache.write(record)
            if self?.diskOperations[url]?.id == opID {
                self?.diskOperations[url] = nil
            }
        }
        self.diskOperations[url] = (opID, task)
    }

    private func removePersisted(url: String, diskCache: DiskCache?) async {
        guard let diskCache else { return }
        let previous = self.diskOperations[url]?.task
        previous?.cancel()
        self.diskOperationID += 1
        let opID = self.diskOperationID
        let task = Task { [weak self] in
            if let previous { await previous.value }
            await diskCache.remove(url)
            if self?.diskOperations[url]?.id == opID {
                self?.diskOperations[url] = nil
            }
        }
        self.diskOperations[url] = (opID, task)
        await task.value
    }

    private func store(_ entry: Entry, for url: String) {
        if self.entries[url] == nil, self.entries.count >= 16,
           let oldest = self.entries.min(by: { $0.value.received < $1.value.received })?.key
        { self.entries[oldest] = nil }
        self.entries[url] = entry
    }

    func invalidate() {
        self.generation &+= 1
        for (_, pending) in self.inFlightLoads {
            pending.task.cancel()
        }
        self.inFlightLoads.removeAll()
        for (_, op) in self.diskOperations {
            op.task.cancel()
        }
        self.diskOperations.removeAll()
        self.entries.removeAll()
        self.failures.removeAll()
        self.reading.removeAll()
        self.linkTitles.removeAll()
    }
}
#endif
