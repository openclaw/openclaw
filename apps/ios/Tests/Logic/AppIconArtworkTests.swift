import CoreGraphics
import Foundation
import ImageIO
import Testing

struct AppIconArtworkTests {
    @Test(arguments: ["AppIcon", "AppIconDebug"], ["1024.png", "1024-dark.png"])
    func `source artwork declares sRGB and every pixel is opaque`(iconSet: String, filename: String) throws {
        let ios = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let url = ios.appendingPathComponent("Sources/Assets.xcassets/\(iconSet).appiconset/\(filename)")
        let png = try Data(contentsOf: url)
        let source = try #require(CGImageSourceCreateWithData(png as CFData, nil))
        let image = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
        #expect(try Self.declaresSRGB(png))
        #expect(image.colorSpace?.name == CGColorSpace.sRGB)

        let rowBytes = image.width * 4
        var pixels = [UInt8](repeating: 0, count: rowBytes * image.height)
        try pixels.withUnsafeMutableBytes { buffer in
            let space = try #require(CGColorSpace(name: CGColorSpace.sRGB))
            let context = try #require(CGContext(
                data: buffer.baseAddress, width: image.width, height: image.height,
                bitsPerComponent: 8, bytesPerRow: rowBytes, space: space,
                bitmapInfo: CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue))
            context.setBlendMode(.copy)
            context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        }
        let opaque = stride(from: 3, to: pixels.count, by: 4).allSatisfy { pixels[$0] == 255 }
        #expect(opaque)
    }

    private static func declaresSRGB(_ png: Data) throws -> Bool {
        var tagged = Data(png.prefix(8))
        var start = 8
        while start + 12 <= png.count {
            let size = png.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: start, as: UInt32.self).bigEndian }
            let end = start + 12 + Int(size)
            try #require(end <= png.count)
            let type = String(decoding: png[(start + 4)..<(start + 8)], as: UTF8.self)
            if ["IHDR", "PLTE", "IDAT", "IEND", "sRGB", "iCCP"].contains(type) {
                tagged.append(png[start..<end])
            }
            start = end
        }
        let source = try #require(CGImageSourceCreateWithData(tagged as CFData, nil))
        let properties = try #require(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
        let image = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
        return properties[kCGImagePropertyProfileName] != nil && image.colorSpace?.name == CGColorSpace.sRGB
    }
}
