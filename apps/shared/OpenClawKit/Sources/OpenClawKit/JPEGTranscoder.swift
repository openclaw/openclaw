import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

enum JPEGTranscodeError: LocalizedError, Sendable {
    case decodeFailed
    case propertiesMissing
    case encodeFailed
    case sizeLimitExceeded(maxBytes: Int, actualBytes: Int)

    var errorDescription: String? {
        switch self {
        case .decodeFailed:
            "Failed to decode image data"
        case .propertiesMissing:
            "Failed to read image properties"
        case .encodeFailed:
            "Failed to encode JPEG"
        case let .sizeLimitExceeded(maxBytes, actualBytes):
            "JPEG exceeds size limit (\(actualBytes) bytes > \(maxBytes) bytes)"
        }
    }
}

struct JPEGTranscoder: Sendable {
    static func clampQuality(_ quality: Double) -> Double {
        min(1.0, max(0.05, quality))
    }

    static func transcodeToJPEG(
        imageData: Data,
        maxWidthPx: Int? = nil,
        maxLongEdgePx: Int? = nil,
        quality: Double,
        maxBytes: Int? = nil) throws -> (data: Data, widthPx: Int, heightPx: Int)
    {
        let result = try self.transcodeToJPEGWithImage(
            imageData: imageData,
            maxWidthPx: maxWidthPx,
            maxLongEdgePx: maxLongEdgePx,
            quality: quality,
            maxBytes: maxBytes)
        return (result.data, result.widthPx, result.heightPx)
    }

    static func transcodeToJPEGWithImage(
        imageData: Data,
        maxWidthPx: Int? = nil,
        maxLongEdgePx: Int? = nil,
        quality: Double,
        maxBytes: Int? = nil) throws -> (data: Data, image: CGImage, widthPx: Int, heightPx: Int)
    {
        guard let src = CGImageSourceCreateWithData(imageData as CFData, nil) else {
            throw JPEGTranscodeError.decodeFailed
        }
        guard
            let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
            let rawWidth = props[kCGImagePropertyPixelWidth] as? NSNumber,
            let rawHeight = props[kCGImagePropertyPixelHeight] as? NSNumber
        else {
            throw JPEGTranscodeError.propertiesMissing
        }

        let pixelWidth = rawWidth.intValue
        let pixelHeight = rawHeight.intValue
        let orientation = (props[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1

        guard pixelWidth > 0, pixelHeight > 0 else {
            throw JPEGTranscodeError.propertiesMissing
        }

        let rotates90 = orientation == 5 || orientation == 6 || orientation == 7 || orientation == 8
        let orientedWidth = rotates90 ? pixelHeight : pixelWidth
        let orientedHeight = rotates90 ? pixelWidth : pixelHeight

        let maxDim = max(orientedWidth, orientedHeight)
        let targetMaxPixelSize: Int = {
            if let maxLongEdgePx, maxLongEdgePx > 0 {
                guard maxDim > maxLongEdgePx else { return maxDim }
                return maxLongEdgePx
            }
            guard let maxWidthPx, maxWidthPx > 0 else { return maxDim }
            guard orientedWidth > maxWidthPx else { return maxDim }

            let scale = Double(maxWidthPx) / Double(orientedWidth)
            return max(1, Int((Double(maxDim) * scale).rounded(.toNearestOrAwayFromZero)))
        }()

        return try self
            .encodeToBudgetWithImage(
                maxPixelSize: targetMaxPixelSize,
                quality: quality,
                maxBytes: maxBytes)
            { maxPixelSize in
                let thumbOpts: [CFString: Any] = [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true,
                    kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
                    kCGImageSourceShouldCacheImmediately: true,
                ]

                guard let img = CGImageSourceCreateThumbnailAtIndex(src, 0, thumbOpts as CFDictionary) else {
                    throw JPEGTranscodeError.decodeFailed
                }
                return img
            }
    }

    static func encodeToBudget(
        maxPixelSize: Int,
        quality: Double,
        maxBytes: Int?,
        thumbnail: (Int) throws -> CGImage) throws -> (data: Data, widthPx: Int, heightPx: Int)
    {
        let result = try self.encodeToBudgetWithImage(
            maxPixelSize: maxPixelSize,
            quality: quality,
            maxBytes: maxBytes,
            thumbnail: thumbnail)
        return (result.data, result.widthPx, result.heightPx)
    }

    static func encodeToBudgetWithImage(
        maxPixelSize: Int,
        quality: Double,
        maxBytes: Int?,
        thumbnail: (Int) throws -> CGImage) throws -> (data: Data, image: CGImage, widthPx: Int, heightPx: Int)
    {
        var targetMaxPixelSize = maxPixelSize
        let byteLimit = if let maxBytes, maxBytes > 0 {
            maxBytes
        } else {
            Int.max
        }
        let quality = self.clampQuality(quality)
        let minQuality = max(0.2, quality * 0.35)
        let minPixelSize = 256
        var actualBytes = 0

        for _ in 0..<6 {
            let image = try Self.flattenAlphaIfNeeded(thumbnail(targetMaxPixelSize))
            var q = quality
            for _ in 0..<6 {
                let out = NSMutableData()
                guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil)
                else {
                    throw JPEGTranscodeError.encodeFailed
                }
                let properties = [kCGImageDestinationLossyCompressionQuality: q] as CFDictionary
                CGImageDestinationAddImage(dest, image, properties)
                guard CGImageDestinationFinalize(dest) else { throw JPEGTranscodeError.encodeFailed }

                actualBytes = out.length
                if actualBytes <= byteLimit {
                    return (out as Data, image, image.width, image.height)
                }
                if q <= minQuality { break }
                q = max(minQuality, q * 0.75)
            }

            let nextPixelSize = max(Int(Double(targetMaxPixelSize) * 0.85), minPixelSize)
            if nextPixelSize == targetMaxPixelSize {
                break
            }
            targetMaxPixelSize = nextPixelSize
        }

        throw JPEGTranscodeError.sizeLimitExceeded(maxBytes: byteLimit, actualBytes: actualBytes)
    }

    private static func flattenAlphaIfNeeded(_ image: CGImage) -> CGImage {
        switch image.alphaInfo {
        case .none, .noneSkipFirst, .noneSkipLast:
            return image
        default:
            break
        }

        guard
            let context = CGContext(
                data: nil,
                width: image.width,
                height: image.height,
                bitsPerComponent: 8,
                bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else {
            return image
        }

        let rect = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        context.fill(rect)
        context.draw(image, in: rect)
        return context.makeImage() ?? image
    }
}
