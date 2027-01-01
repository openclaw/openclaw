import CryptoKit
import Foundation
import Testing
@testable import OpenClawKit

@MainActor
@Suite(.serialized)
struct DictationPackStoreTests {
    /// gzip of "voice pack", as "gzip -n" writes it.
    private static let archive = Data(
        base64Encoded: "H4sIAAAAAAAAAyvLz0xOVShITM4GAOYOn8EKAAAA")!

    @Test func `an interrupted download resumes where it stopped and can be removed`() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let suite = "dictation-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [PackServer.self]
        PackServer.archive = Self.archive
        PackServer.dropsModelAfter = 12
        PackServer.ranges = []
        let open = {
            DictationPackStore(
                catalog: self.catalog(),
                directory: directory,
                defaults: defaults,
                session: URLSession(configuration: configuration))
        }
        let store = open()

        let offered = try #require(store.packToOffer(localeID: "pt-BR"))
        store.answerOffer(for: offered, accepted: true)
        try await self.settle(store, offered)
        #expect(store.status(of: offered) == .failed(.interrupted))
        #expect(open().status(of: offered) == .failed(.interrupted))
        #expect(store.readyFiles(localeID: "pt-BR") == nil)

        PackServer.dropsModelAfter = nil
        #expect(store.packToOffer(localeID: "pt-BR") == nil)
        try await self.settle(store, offered)
        let files = try #require(store.readyFiles(localeID: "pt-BR"))
        #expect(PackServer.ranges == ["bytes=12-"])
        #expect(try Data(contentsOf: files.model) == Data("voice pack".utf8))

        await store.remove(offered)
        #expect(store.status(of: offered) == .notDownloaded)
        #expect(try FileManager.default.contentsOfDirectory(atPath: directory.path).isEmpty)
    }

    @Test(arguments: [
        ("pt-BR", "pt"), ("nb-NO", "no-Bokmål"), ("zh-TW", "zh-Hant"), ("zh-Hans-CN", "zh-Hans"),
        ("sr-Latn-RS", "sr_latn"), ("eu-ES", nil),
    ])
    func `each language finds its pack or keeps the system engine`(localeID: String, code: String?) throws {
        #expect(try #require(DictationPackCatalog.bundled).pack(localeID: localeID)?.languageCode == code)
    }

    @Test func `live words are replaced as the sentence settles`() throws {
        var transcript = DictationTranscript()
        try transcript.apply(Data(#"[{"type":"commit","words":[{"text":"Abre"}]}]"#.utf8))
        try transcript.apply(Data(#"[{"type":"partial","open":[{"text":"a"}],"tail":[{"text":"pulo"}]}]"#.utf8))
        #expect(transcript.text == "Abre a pulo")
        try transcript.apply(Data(#"[{"type":"commit","words":[{"text":"a"},{"text":"pull..."}]}]"#.utf8))
        #expect(transcript.finalText == "Abre a pull")
        try transcript.apply(Data(#"[{"type":"partial","open":[],"tail":[{"text":"request"}]}]"#.utf8))
        try transcript.apply(Data(#"[{"type":"partial","open":[],"tail":[]}]"#.utf8))
        #expect(transcript.finalText == "Abre a pull... request")
    }

    private func settle(_ store: DictationPackStore, _ pack: DictationPack) async throws {
        while case .downloading = store.status(of: pack) {
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    private func catalog() -> DictationPackCatalog {
        let hash = SHA256.hash(data: Self.archive).map { String(format: "%02x", $0) }.joined()
        func asset(_ file: String) -> DictationPack.Asset {
            .init(file: file, bytes: Int64(Self.archive.count), sha256: hash)
        }
        return DictationPackCatalog(
            modelBaseUrl: URL(string: "https://packs.test/")!,
            vocabulary: "",
            voiceDetector: asset("detector"),
            packs: ["shared": asset("model")],
            languages: ["pt": .init(pack: "shared", code: "pt")])
    }
}

private final class PackServer: URLProtocol {
    nonisolated(unsafe) static var archive = Data()
    nonisolated(unsafe) static var dropsModelAfter: Int?
    nonisolated(unsafe) static var ranges: [String] = []

    override static func canInit(with _: URLRequest) -> Bool {
        true
    }

    override static func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        guard let url = self.request.url else { return }
        let range = self.request.value(forHTTPHeaderField: "Range")
        if let range { Self.ranges.append(range) }
        let start = range.flatMap { Int($0.dropFirst("bytes=".count).dropLast()) } ?? 0
        let response = HTTPURLResponse(
            url: url, statusCode: range == nil ? 200 : 206, httpVersion: nil, headerFields: nil)!
        self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        let body = Self.archive.dropFirst(start)
        let limit = url.lastPathComponent == "model" ? Self.dropsModelAfter : nil
        self.client?.urlProtocol(self, didLoad: Data(limit.map { body.prefix($0) } ?? body))
        self.client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
