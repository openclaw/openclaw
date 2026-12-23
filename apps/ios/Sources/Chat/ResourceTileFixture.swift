import Foundation
import OpenClawChatUI
import OpenClawProtocol

enum ResourceTileFixture {
    static let flag = "--openclaw-resource-tile-fixture"
    private static let prefix = "artifact_managed_media_tile-"

    static func history() throws -> [AnyCodable]? {
        guard ProcessInfo.processInfo.arguments.contains(self.flag) else { return nil }
        let now = Int(Date.now.timeIntervalSince1970 * 1000) - 60000
        let id = self.prefix
        return try JSONDecoder().decode([AnyCodable].self, from: Data(#"""
        [{"role":"user","timestamp":\#(now),"__openclaw":{"id":"tile-ask"},
          "content":[{"type":"text","text":"Send me the launch plan and the intro narration."}]},
         {"role":"assistant","timestamp":\#(now + 1000),"__openclaw":{"id":"tile-reply"},
          "content":[{"type":"text","text":"Here’s the launch plan with the build output:"},
                     {"type":"file","mimeType":"application/pdf",
                      "fileName":"Launch plan and release checklist for the December build.pdf",
                      "artifactId":"\#(id)plan","sizeBytes":253952},
                     {"type":"file","mimeType":"application/zip","fileName":"build-logs.zip",
                      "artifactId":"\#(id)slow","sizeBytes":1048576},
                     {"type":"audio","mimeType":"audio/mp4","fileName":"intro-narration.m4a",
                      "artifactId":"\#(id)narration","durationSeconds":14},
                     {"type":"audio","mimeType":"audio/mp4","fileName":"outro-narration.m4a",
                      "artifactId":"\#(id)missing","durationSeconds":9}]}]
        """#.utf8))
    }

    #if DEBUG
    static func media(id: String) async throws -> OpenClawChatLoadedMedia? {
        guard ProcessInfo.processInfo.arguments.contains(self.flag), id.hasPrefix(self.prefix) else { return nil }
        switch id.dropFirst(self.prefix.count) {
        case "plan":
            return .data(.init(data: Data("%PDF-1.4\n%%EOF\n".utf8), mimeType: "application/pdf"))
        case "slow":
            try await Task.sleep(for: .seconds(600))
            return nil
        case "narration":
            return .data(.init(data: self.silentWAV(seconds: 14), mimeType: "audio/wav"))
        default:
            throw URLError(.fileDoesNotExist)
        }
    }

    static func speechResponse() async throws -> Data? {
        let arguments = ProcessInfo.processInfo.arguments
        guard arguments.contains("--openclaw-screenshot-mode"),
              arguments.contains("--openclaw-speech-fixture") else { return nil }
        try await Task.sleep(for: .seconds(5))
        return try JSONEncoder().encode(TtsSpeakResult(
            audiobase64: self.silentWAV(seconds: 6).base64EncodedString(),
            provider: "fixture",
            outputformat: "wav",
            mimetype: "audio/wav",
            fileextension: ".wav"))
    }

    private static func silentWAV(seconds: Int) -> Data {
        let rate: UInt32 = 8000
        let samples = UInt32(seconds) * rate
        var data = Data()
        func append(_ value: some FixedWidthInteger) {
            withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
        }
        data.append(contentsOf: Array("RIFF".utf8))
        append(UInt32(36 + samples * 2))
        data.append(contentsOf: Array("WAVEfmt ".utf8))
        append(UInt32(16))
        append(UInt16(1))
        append(UInt16(1))
        append(rate)
        append(rate * 2)
        append(UInt16(2))
        append(UInt16(16))
        data.append(contentsOf: Array("data".utf8))
        append(samples * 2)
        data.append(Data(count: Int(samples) * 2))
        return data
    }
    #endif
}
