#if !os(watchOS)
import Compression
import CryptoKit
import Foundation
import Observation

/// Owns the on-device dictation preference and its downloaded language packs.
@MainActor
@Observable
public final class DictationPackStore {
    public static let shared = DictationPackStore()
    public static let enginePreferenceKey = "dictation.engine"

    public enum Engine: String, Sendable {
        case device
        case system
    }

    public enum Failure: Equatable, Sendable {
        case interrupted
        case storage
    }

    public enum Status: Equatable, Sendable {
        case notDownloaded
        case downloading(Double)
        case downloaded
        case failed(Failure)
    }

    public struct Files: Equatable, Sendable {
        public let model: URL
        public let voiceDetector: URL
        public let languageCode: String
        /// Product terms the engine should prefer over similar-sounding words.
        public let vocabulary: String
    }

    private static let answeredKey = "dictation.offer.answered"
    private static let acceptedKey = "dictation.offer.accepted"

    private let catalog: DictationPackCatalog?
    private let directory: URL
    private let defaults: UserDefaults
    private let session: URLSession
    private var progress: [String: Status] = [:]
    @ObservationIgnored private var downloads: [String: Task<Void, Never>] = [:]

    init(
        catalog: DictationPackCatalog? = .bundled,
        directory: URL = URL.applicationSupportDirectory.appending(path: "OpenClaw/Dictation"),
        defaults: UserDefaults = .standard,
        session: URLSession = .shared)
    {
        self.catalog = catalog
        self.directory = directory
        self.defaults = defaults
        self.session = session
    }

    public var engine: Engine {
        self.defaults.string(forKey: Self.enginePreferenceKey).flatMap(Engine.init) ?? .device
    }

    public func pack(localeID: String) -> DictationPack? {
        self.catalog?.pack(localeID: localeID)
    }

    /// The pack for the current language, then every other downloaded pack.
    public func visiblePacks(localeID: String) -> [DictationPack] {
        let current = self.pack(localeID: localeID)
        let others = (self.catalog?.packs.keys.sorted() ?? [])
            .compactMap { self.catalog?.pack(id: $0, languageCode: "") }
            .filter { $0.id != current?.id && self.status(of: $0) != .notDownloaded }
        return [current].compactMap(\.self) + others
    }

    public func languageNames(of pack: DictationPack) -> String {
        self.catalog?.languageNames(packID: pack.id) ?? pack.id
    }

    public func status(of pack: DictationPack) -> Status {
        if let progress = self.progress[pack.id] { return progress }
        if self.files(for: pack) != nil { return .downloaded }
        let partial = pack.model.partialURL(in: self.directory, packID: pack.id)
        return FileManager.default.fileExists(atPath: partial.path) ? .failed(.interrupted) : .notDownloaded
    }

    /// The files to run now: the engine is chosen, and this language's pack is complete.
    public func readyFiles(localeID: String) -> Files? {
        guard self.engine == .device, let pack = self.pack(localeID: localeID) else { return nil }
        return self.files(for: pack)
    }

    /// The pack to offer before this dictation. An accepted download that was interrupted resumes instead.
    public func packToOffer(localeID: String) -> DictationPack? {
        guard self.engine == .device, let pack = self.pack(localeID: localeID), self.files(for: pack) == nil else {
            return nil
        }
        if self.contains(pack, in: Self.acceptedKey) {
            self.download(pack)
            return nil
        }
        return self.contains(pack, in: Self.answeredKey) ? nil : pack
    }

    public func answerOffer(for pack: DictationPack, accepted: Bool) {
        self.set(pack, in: Self.answeredKey, to: true)
        if accepted { self.download(pack) }
    }

    public func download(_ pack: DictationPack) {
        guard self.downloads[pack.id] == nil, self.files(for: pack) == nil else { return }
        self.set(pack, in: Self.answeredKey, to: true)
        self.set(pack, in: Self.acceptedKey, to: true)
        self.progress[pack.id] = .downloading(0)
        let (directory, session) = (self.directory, self.session)
        let report: @Sendable (Double) async -> Void = { [weak self] in await self?.report($0, packID: pack.id) }
        self.downloads[pack.id] = Task { [weak self] in
            var finished: Status?
            do {
                try await DictationPackDownload(directory: directory, session: session).run(pack, progress: report)
            } catch let error as CocoaError where error.code == .fileWriteOutOfSpace {
                finished = .failed(.storage)
            } catch {
                finished = .failed(.interrupted)
            }
            guard !Task.isCancelled, let self else { return }
            self.downloads[pack.id] = nil
            self.progress[pack.id] = finished
        }
    }

    public func remove(_ pack: DictationPack) async {
        self.set(pack, in: Self.acceptedKey, to: false)
        let download = self.downloads.removeValue(forKey: pack.id)
        download?.cancel()
        await download?.value
        var files = [pack.model, pack.voiceDetector].map { $0.partialURL(in: self.directory, packID: pack.id) }
        files.append(pack.model.installedURL(in: self.directory))
        let othersRemain = self.visiblePacks(localeID: "").contains { $0.id != pack.id }
        if !othersRemain { files.append(pack.voiceDetector.installedURL(in: self.directory)) }
        for url in files {
            try? FileManager.default.removeItem(at: url)
        }
        self.progress[pack.id] = .notDownloaded
    }

    private func report(_ fraction: Double, packID: String) {
        guard self.downloads[packID] != nil else { return }
        self.progress[packID] = .downloading(fraction)
    }

    private func files(for pack: DictationPack) -> Files? {
        let model = pack.model.installedURL(in: self.directory)
        let detector = pack.voiceDetector.installedURL(in: self.directory)
        guard FileManager.default.fileExists(atPath: model.path), FileManager.default.fileExists(atPath: detector.path)
        else { return nil }
        return Files(
            model: model,
            voiceDetector: detector,
            languageCode: pack.languageCode,
            vocabulary: self.catalog?.vocabulary ?? "")
    }

    private func contains(_ pack: DictationPack, in key: String) -> Bool {
        self.defaults.stringArray(forKey: key)?.contains(pack.id) == true
    }

    private func set(_ pack: DictationPack, in key: String, to included: Bool) {
        var ids = Set(self.defaults.stringArray(forKey: key) ?? [])
        if included { ids.insert(pack.id) } else { ids.remove(pack.id) }
        self.defaults.set(ids.sorted(), forKey: key)
    }
}

extension DictationPack.Asset {
    /// Names include the hash, so a new model version never reuses an old file.
    private func url(in directory: URL, suffix: String) -> URL {
        directory.appending(path: "\(self.file)-\(self.sha256.prefix(16))\(suffix)")
    }

    func installedURL(in directory: URL) -> URL {
        self.url(in: directory, suffix: "")
    }

    /// Packs share the voice detector, so each download keeps its own partial file.
    func partialURL(in directory: URL, packID: String) -> URL {
        self.url(in: directory, suffix: "-\(packID).part")
    }
}

struct DictationPackDownload {
    let directory: URL
    let session: URLSession

    func run(_ pack: DictationPack, progress: @escaping @Sendable (Double) async -> Void) async throws {
        try FileManager.default.createDirectory(at: self.directory, withIntermediateDirectories: true)
        var directory = self.directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)

        let missing = [pack.voiceDetector, pack.model].filter {
            !FileManager.default.fileExists(atPath: $0.installedURL(in: self.directory).path)
        }
        let total = missing.reduce(0) { $0 + $1.bytes }
        // The unpacked copy exists beside the download until it is verified and moved into place.
        let available = try directory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
            .volumeAvailableCapacityForImportantUsage
        if let available, available < total * 3 { throw CocoaError(.fileWriteOutOfSpace) }

        var completed: Int64 = 0
        for asset in missing {
            let base = completed
            let partial = asset.partialURL(in: self.directory, packID: pack.id)
            try await self.fetch(asset, from: pack.baseURL.appending(path: asset.file), to: partial) { received in
                await progress(Double(base + received) / Double(total))
            }
            try self.install(asset, from: partial)
            completed += asset.bytes
        }
    }

    private func fetch(
        _ asset: DictationPack.Asset,
        from url: URL,
        to partial: URL,
        progress: @Sendable (Int64) async -> Void) async throws
    {
        if !FileManager.default.fileExists(atPath: partial.path) {
            try Data().write(to: partial)
        }
        let file = try FileHandle(forWritingTo: partial)
        defer { try? file.close() }
        var received = try Int64(file.seekToEnd())
        if received >= asset.bytes { return }

        var request = URLRequest(url: url)
        if received > 0 { request.setValue("bytes=\(received)-", forHTTPHeaderField: "Range") }
        let (bytes, response) = try await self.session.bytes(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode
        guard status == 200 || status == 206 else { throw URLError(.badServerResponse) }
        if status == 200, received > 0 {
            try file.truncate(atOffset: 0)
            received = 0
        }

        let chunkSize = 1 << 18
        var chunk = Data(capacity: chunkSize)
        for try await byte in bytes {
            chunk.append(byte)
            guard chunk.count == chunkSize else { continue }
            try file.write(contentsOf: chunk)
            received += Int64(chunk.count)
            guard received <= asset.bytes else { break }
            chunk.removeAll(keepingCapacity: true)
            await progress(received)
        }
        try file.write(contentsOf: chunk)
        guard received + Int64(chunk.count) == asset.bytes else { throw URLError(.networkConnectionLost) }
    }

    private func install(_ asset: DictationPack.Asset, from partial: URL) throws {
        let archive = try Data(contentsOf: partial, options: .mappedIfSafe)
        guard SHA256.hash(data: archive).map({ String(format: "%02x", $0) }).joined() == asset.sha256 else {
            try FileManager.default.removeItem(at: partial)
            throw URLError(.cannotDecodeContentData)
        }
        let unpacked = self.directory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: unpacked) }
        try Data().write(to: unpacked)
        let output = try FileHandle(forWritingTo: unpacked)
        defer { try? output.close() }
        var position = try archive.gzipHeaderLength()
        let filter = try InputFilter(.decompress, using: .zlib) { count -> Data? in
            let end = Swift.min(position + count, archive.count)
            defer { position = end }
            return position < end ? archive.subdata(in: position..<end) : nil
        }
        while let block = try filter.readData(ofLength: 1 << 20), !block.isEmpty {
            try output.write(contentsOf: block)
        }
        let installed = asset.installedURL(in: self.directory)
        if !FileManager.default.fileExists(atPath: installed.path) {
            try FileManager.default.moveItem(at: unpacked, to: installed)
        }
        try FileManager.default.removeItem(at: partial)
    }
}

extension Data {
    /// Compression reads raw DEFLATE; the packs carry a gzip header with an optional file name.
    fileprivate func gzipHeaderLength() throws -> Int {
        guard self.count > 18, self[0] == 0x1F, self[1] == 0x8B, self[2] == 8, self[3] & ~0x08 == 0 else {
            throw CocoaError(.fileReadCorruptFile)
        }
        guard self[3] & 0x08 != 0 else { return 10 }
        guard let end = self[10...].firstIndex(of: 0) else { throw CocoaError(.fileReadCorruptFile) }
        return end + 1
    }
}
#endif
