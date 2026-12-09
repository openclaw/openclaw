import Foundation
import Testing
@testable import OpenClaw

struct LicenseDocumentLoaderTests {
    @Test func `loads only utf8 text licenses sorted alphabetically by title`() throws {
        let directory = try Self.makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }

        try "Gamma License".write(
            to: directory.appendingPathComponent("Gamma.txt"),
            atomically: true,
            encoding: .utf8)
        try "Alpha License".write(
            to: directory.appendingPathComponent("Alpha.txt"),
            atomically: true,
            encoding: .utf8)
        try "Ignored".write(
            to: directory.appendingPathComponent("Beta.md"),
            atomically: true,
            encoding: .utf8)
        try "Hidden".write(
            to: directory.appendingPathComponent(".Hidden.txt"),
            atomically: true,
            encoding: .utf8)

        let documents = LicenseDocumentLoader.documents(in: directory)

        #expect(documents.map(\.filename) == ["Alpha.txt", "Gamma.txt"])
        #expect(documents.map(\.title) == ["Alpha", "Gamma"])
        #expect(documents.map(\.body) == ["Alpha License", "Gamma License"])
    }

    @Test func `derives readable titles from license filenames`() {
        #expect(LicenseDocumentLoader.title(from: "WebRTC.txt") == "WebRTC")
        #expect(LicenseDocumentLoader.title(from: "SwiftUI Siri Waveform.txt") == "SwiftUI Siri Waveform")
        #expect(LicenseDocumentLoader.title(from: "openclaw_plugin_sdk.txt") == "openclaw plugin sdk")
        #expect(LicenseDocumentLoader.title(from: "010-WebRTC.txt") == "010 WebRTC")
    }

    @Test func `bundled licenses match the files on reopening`() throws {
        let resources = try #require(Bundle.main.resourceURL)
        let directory = resources.appendingPathComponent(LicenseDocumentLoader.directoryName, isDirectory: true)
        let expected = LicenseDocumentLoader.documents(in: directory)
        try #require(!expected.isEmpty)
        for _ in 0..<2 {
            let documents = LicenseDocumentLoader.bundledDocuments()
            #expect(documents.map(\.filename) == expected.map(\.filename))
            #expect(documents.map(\.title) == expected.map(\.title))
            #expect(documents.map(\.body) == expected.map(\.body))
        }
    }

    @Test func `bundles third party attributions`() throws {
        let documents = LicenseDocumentLoader.bundledDocuments()
        let expected = [
            ("GitHub Octicons.txt", "GitHub Inc.", "MIT License"),
            ("llama.cpp.txt", "The ggml authors", "MIT License"),
            ("Lobe Icons.txt", "LobeHub", "MIT License"),
            ("Lucide.txt", "Lucide Icons and Contributors", "ISC License"),
            ("SwiftUI Siri Waveform.txt", "Copyright (c) 2019 Noah Chalifour", "MIT License"),
            ("Pele.txt", "Copyright (c) 2026 kepano", "MIT License"),
            ("DOMPurify.txt", "Mozilla Public License Version 2.0", "Apache License"),
            (
                "Pele.txt",
                "Copyright (c) 2026 Lucide Icons and Contributors",
                "Permission to use, copy, modify, and/or distribute"),
        ]
        for (filename, attribution, license) in expected {
            let document = try #require(documents.first { $0.filename == filename })
            #expect(document.body.contains(attribution))
            #expect(document.body.contains(license))
        }
    }

    private static func makeTemporaryDirectory() throws -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("OpenClawLicenseDocumentLoaderTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory
    }
}
