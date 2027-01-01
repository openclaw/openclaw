import Foundation
import Testing
@testable import OpenClaw

struct WatchFaceSetupTests {
    @Test @MainActor func `x large ships with its apple preview`() throws {
        let face = try #require(WatchFacePackage.xLarge())
        #expect(face.file.isFileURL)
        #expect(face.file.pathExtension == "watchface")
        #expect(try Data(contentsOf: face.file).starts(with: [0x50, 0x4B, 0x03, 0x04]))
        #expect(face.preview.size.height > face.preview.size.width)
        if Bundle.main.bundleIdentifier != "ai.openclawfoundation.app" {
            #expect(!face.includesLobster)
            #expect(face.file.lastPathComponent == "X-Large.watchface")
        }
    }
}
