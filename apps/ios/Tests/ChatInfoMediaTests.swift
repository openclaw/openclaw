import OpenClawKit
import OpenClawProtocol
import Testing
import UIKit
@testable import OpenClaw

struct ChatInfoMediaTests {
    @Test @MainActor func `WebP thumbnails preserve transparency in the cache`() async throws {
        let data = try #require(Data(base64Encoded: "UklGRiIAAABXRUJQVlA4TBUAAAAvAUAAEA8Q8x/zHwyFAAKgoInofzQA"))
        let key = UUID().uuidString
        let image = try await ChatInfoThumbnails.store(data, for: key)
        #expect(image.size == CGSize(width: 2, height: 2))
        #expect(ChatInfoThumbnails.image(for: key) === image)
        let cgImage = try #require(image.cgImage)
        var pixels = [UInt8](repeating: 0, count: 16)
        try pixels.withUnsafeMutableBytes { bytes in
            let context = try #require(CGContext(
                data: bytes.baseAddress,
                width: 2,
                height: 2,
                bitsPerComponent: 8,
                bytesPerRow: 8,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            context.draw(cgImage, in: CGRect(x: 0, y: 0, width: 2, height: 2))
        }
        let colors = stride(from: 0, to: pixels.count, by: 4).map { Array(pixels[$0..<($0 + 4)]) }
        #expect(colors.filter { $0 == [0, 0, 0, 0] }.count == 1)
        #expect(colors.filter { $0 == [255, 0, 0, 255] }.count == 3)
    }

    @Test @MainActor func `invalid thumbnails leave no cached image`() async {
        let key = UUID().uuidString
        do {
            _ = try await ChatInfoThumbnails.store(Data([1, 2, 3]), for: key)
            Issue.record("Invalid image bytes were cached")
        } catch {
            #expect((error as? URLError)?.code == .cannotDecodeContentData)
        }
        #expect(ChatInfoThumbnails.image(for: key) == nil)
    }

    private func item(_ id: String, seq: Int?) -> ArtifactSummary {
        ArtifactSummary(id: id, type: "image", title: id, messageseq: seq, download: ["mode": AnyCodable("bytes")])
    }

    @Test func `newest artifacts come first and undated ones last`() {
        let items = [self.item("a", seq: 2), self.item("b", seq: nil), self.item("c", seq: 9), self.item("d", seq: 2)]
        #expect(ChatInfoVisit.newestFirst(items).map(\.id) == ["c", "d", "a", "b"])
    }

    @Test func `a failed re-read keeps items already on screen`() {
        let shown = ChatInfoRead<[Int]>.loaded([1])
        guard case .loaded([1]) = shown.replaced(by: .failed) else { Issue.record("dropped loaded items")
            return
        }
        guard case .loaded([2]) = shown.replaced(by: .loaded([2])) else { Issue.record("kept stale items")
            return
        }
        guard case .failed = ChatInfoRead<[Int]>.loading.replaced(by: .failed) else {
            Issue.record("hid a first failure")
            return
        }
    }
}
