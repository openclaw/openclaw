import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import OpenClawKit

struct ChatImageProcessorTests {
    private func syntheticJPEG(width: Int, height: Int) throws -> Data {
        guard
            let context = CGContext(
                data: nil,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else {
            throw NSError(domain: "ChatImageProcessorTests", code: 1)
        }

        context.setFillColor(CGColor(red: 0.8, green: 0.2, blue: 0.4, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.setFillColor(CGColor(red: 0.1, green: 0.7, blue: 0.3, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width / 2, height: height / 2))

        guard let image = context.makeImage() else {
            throw NSError(domain: "ChatImageProcessorTests", code: 2)
        }

        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)
        else {
            throw NSError(domain: "ChatImageProcessorTests", code: 3)
        }

        let properties: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: 0.95,
            kCGImagePropertyExifDictionary: [
                kCGImagePropertyExifDateTimeOriginal: "2026:04:20 16:30:00",
                kCGImagePropertyExifLensModel: "Leaky Lens 50mm f/1.4",
            ] as CFDictionary,
            kCGImagePropertyGPSDictionary: [
                kCGImagePropertyGPSLatitude: 60.02,
                kCGImagePropertyGPSLatitudeRef: "N",
                kCGImagePropertyGPSLongitude: 10.95,
                kCGImagePropertyGPSLongitudeRef: "E",
            ] as CFDictionary,
            kCGImagePropertyTIFFDictionary: [
                kCGImagePropertyTIFFMake: "LeakCorp",
                kCGImagePropertyTIFFModel: "Privacy-Leaker-1",
            ] as CFDictionary,
        ]
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else {
            throw NSError(domain: "ChatImageProcessorTests", code: 4)
        }
        return data as Data
    }

    private func syntheticPNGWithAlpha(width: Int, height: Int) throws -> Data {
        guard
            let context = CGContext(
                data: nil,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else {
            throw NSError(domain: "ChatImageProcessorTests", code: 5)
        }

        context.clear(CGRect(x: 0, y: 0, width: width, height: height))
        context.setFillColor(CGColor(red: 0, green: 0, blue: 1, alpha: 0.5))
        context.fill(CGRect(x: 0, y: 0, width: width / 4, height: height))
        context.setFillColor(CGColor(red: 1, green: 0, blue: 0, alpha: 1))
        context.fill(CGRect(x: width / 4, y: height / 4, width: width / 2, height: height / 2))

        guard let image = context.makeImage() else {
            throw NSError(domain: "ChatImageProcessorTests", code: 6)
        }

        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil)
        else {
            throw NSError(domain: "ChatImageProcessorTests", code: 7)
        }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else {
            throw NSError(domain: "ChatImageProcessorTests", code: 8)
        }
        return data as Data
    }

    private func rgb(in image: CGImage, atX x: Int) throws -> (red: UInt8, green: UInt8, blue: UInt8) {
        let pixel = try #require(image.cropping(to: CGRect(x: x, y: image.height / 2, width: 1, height: 1)))
        let colorSpace = try #require(CGColorSpace(name: CGColorSpace.sRGB))
        var bytes = [UInt8](repeating: 0, count: 4)
        try bytes.withUnsafeMutableBytes { buffer in
            let context = try #require(CGContext(
                data: buffer.baseAddress,
                width: 1,
                height: 1,
                bitsPerComponent: 8,
                bytesPerRow: 4,
                space: colorSpace,
                bitmapInfo: CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.noneSkipLast.rawValue))
            context.draw(pixel, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        }
        return (bytes[0], bytes[1], bytes[2])
    }

    private func properties(for data: Data) -> [CFString: Any] {
        guard
            let source = CGImageSourceCreateWithData(data as CFData, nil),
            let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        else {
            return [:]
        }
        return properties
    }

    private func dimensions(for data: Data) -> (width: Int, height: Int)? {
        let properties = self.properties(for: data)
        guard
            let width = properties[kCGImagePropertyPixelWidth] as? NSNumber,
            let height = properties[kCGImagePropertyPixelHeight] as? NSNumber
        else {
            return nil
        }
        return (width.intValue, height.intValue)
    }

    @Test func `resizes landscape long edge to upload limit`() throws {
        let source = try self.syntheticJPEG(width: 4000, height: 3000)
        let output = try ChatImageProcessor.processForUpload(data: source)
        let dimensions = try #require(self.dimensions(for: output))

        #expect(max(dimensions.width, dimensions.height) <= ChatImageProcessor.maxLongEdgePx)
        #expect(abs((Double(dimensions.width) / Double(dimensions.height)) - (4000.0 / 3000.0)) <= 0.02)
    }

    @Test func `resizes portrait long edge to upload limit`() throws {
        let source = try self.syntheticJPEG(width: 3000, height: 4000)
        let output = try ChatImageProcessor.processForUpload(data: source)
        let dimensions = try #require(self.dimensions(for: output))

        #expect(max(dimensions.width, dimensions.height) <= ChatImageProcessor.maxLongEdgePx)
        #expect(abs((Double(dimensions.width) / Double(dimensions.height)) - (3000.0 / 4000.0)) <= 0.02)
    }

    @Test func `resizes narrow tall long edge to upload limit`() throws {
        let source = try self.syntheticJPEG(width: 1080, height: 2400)
        let output = try ChatImageProcessor.processForUpload(data: source)
        let dimensions = try #require(self.dimensions(for: output))

        #expect(max(dimensions.width, dimensions.height) <= ChatImageProcessor.maxLongEdgePx)
        #expect(abs((Double(dimensions.width) / Double(dimensions.height)) - (1080.0 / 2400.0)) <= 0.02)
    }

    @Test func `small image is not upscaled`() throws {
        let source = try self.syntheticJPEG(width: 400, height: 300)
        let output = try ChatImageProcessor.processForUpload(data: source)
        let dimensions = try #require(self.dimensions(for: output))

        #expect(max(dimensions.width, dimensions.height) <= 400)
    }

    @Test func `output fits payload budget`() throws {
        let source = try self.syntheticJPEG(width: 4000, height: 3000)
        let output = try ChatImageProcessor.processForUpload(data: source)

        #expect(output.count <= ChatImageProcessor.maxPayloadBytes)
    }

    @Test func `rejects non image data`() {
        let garbage = Data("not an image".utf8)

        #expect(throws: ChatImageProcessor.ProcessError.self) {
            _ = try ChatImageProcessor.processForUpload(data: garbage)
        }
    }

    @Test func `strips source metadata from output`() throws {
        let source = try self.syntheticJPEG(width: 3000, height: 2000)
        let output = try ChatImageProcessor.processForUpload(data: source)
        let properties = self.properties(for: output)
        let gps = properties[kCGImagePropertyGPSDictionary] as? [CFString: Any] ?? [:]

        #expect(gps.isEmpty)
        for needle in ["Leaky Lens", "LeakCorp", "Privacy-Leaker", "2026:04:20"] {
            #expect(output.range(of: Data(needle.utf8)) == nil)
        }
    }

    @Test func `composites transparent PNG pixels over white in chat JPEGs`() throws {
        let source = try self.syntheticPNGWithAlpha(width: 800, height: 600)
        let output = try ChatImageProcessor.processForUpload(data: source)
        let imageSource = try #require(CGImageSourceCreateWithData(output as CFData, nil))
        let image = try #require(CGImageSourceCreateImageAtIndex(imageSource, 0, nil))

        #expect([.none, .noneSkipFirst, .noneSkipLast].contains(image.alphaInfo))

        let background = try self.rgb(in: image, atX: image.width * 7 / 8)
        #expect(background.red >= 253 && background.green >= 253 && background.blue >= 253)

        let translucent = try self.rgb(in: image, atX: image.width / 8)
        #expect((100...205).contains(translucent.red) && (100...205).contains(translucent.green))
        #expect(translucent.blue > 240)

        let foreground = try self.rgb(in: image, atX: image.width / 2)
        let pngSource = try #require(CGImageSourceCreateWithData(source as CFData, nil))
        let png = try #require(CGImageSourceCreateImageAtIndex(pngSource, 0, nil))
        let original = try self.rgb(in: png, atX: png.width / 2)
        #expect(abs(Int(foreground.red) - Int(original.red)) <= 12)
        #expect(abs(Int(foreground.green) - Int(original.green)) <= 12)
        #expect(abs(Int(foreground.blue) - Int(original.blue)) <= 12)
    }
}
