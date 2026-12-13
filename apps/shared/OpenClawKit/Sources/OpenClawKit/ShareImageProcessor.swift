import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Share Extension image policy built on the shared, orientation-normalizing JPEG transcoder.
public enum ShareImageProcessor {
    public static let maxLongEdgePx = 2560
    /// A large photo is first decoded at a power-of-two fraction of its size, but never below this long edge.
    public static let minimumLongEdgePx = 2000
    public static let jpegQuality = 0.9
    public static let maxPayloadBytes = 5_000_000

    public enum ProcessError: Error, Equatable, Sendable {
        case invalidImage
        case encodeFailed
        case sizeLimitExceeded
    }

    public static func processForUpload(data: Data) throws -> Data {
        // Decoding a 12 MP photo whole takes about 80 MB, close to the extension's memory limit.
        // A reduced decode keeps the peak near 30 MB; the transcoder then normalizes it as before.
        let input = self.reducedDecode(of: data) ?? data
        do {
            return try JPEGTranscoder.transcodeToJPEG(
                imageData: input,
                maxLongEdgePx: self.maxLongEdgePx,
                quality: self.jpegQuality,
                maxBytes: self.maxPayloadBytes).data
        } catch JPEGTranscodeError.decodeFailed, JPEGTranscodeError.propertiesMissing {
            throw ProcessError.invalidImage
        } catch JPEGTranscodeError.sizeLimitExceeded {
            throw ProcessError.sizeLimitExceeded
        } catch {
            throw ProcessError.encodeFailed
        }
    }

    /// Re-encodes a large opaque image from a subsampled decode, keeping its orientation tag.
    /// Returns nil when the image is small, has transparency, or the format ignores subsampling.
    static func reducedDecode(of data: Data) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let height = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
              (properties[kCGImagePropertyHasAlpha] as? Bool) != true
        else { return nil }
        let longEdge = max(width, height)
        guard let factor = [8, 4, 2].first(where: { longEdge / $0 >= self.minimumLongEdgePx }),
              let image = CGImageSourceCreateImageAtIndex(
                  source,
                  0,
                  [kCGImageSourceSubsampleFactor: factor] as CFDictionary),
              max(image.width, image.height) < longEdge
        else { return nil }
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            output,
            UTType.jpeg.identifier as CFString,
            1,
            nil)
        else { return nil }
        var options: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: 0.95]
        if let orientation = properties[kCGImagePropertyOrientation] {
            options[kCGImagePropertyOrientation] = orientation
        }
        CGImageDestinationAddImage(destination, image, options as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return output as Data
    }
}
