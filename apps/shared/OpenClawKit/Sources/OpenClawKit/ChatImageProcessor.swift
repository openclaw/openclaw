import CoreGraphics
import Foundation
#if canImport(UIKit) && !os(watchOS)
import UIKit
#endif

public enum ChatImageProcessor {
    public static let maxLongEdgePx = 1600
    public static let jpegQuality = 0.8
    public static let maxPayloadBytes = 3_500_000

    public enum ProcessError: Error, LocalizedError, Sendable {
        case notAnImage
        case decodeFailed
        case encodeFailed

        public var errorDescription: String? {
            switch self {
            case .notAnImage:
                "The data is not a recognizable image."
            case .decodeFailed:
                "The image could not be decoded."
            case .encodeFailed:
                "The image could not be resized to fit the chat upload limit."
            }
        }
    }

    #if canImport(UIKit) && !os(watchOS)
    public static func processForUpload(image: UIImage) throws -> Data {
        let width = image.size.width * image.scale
        let height = image.size.height * image.scale
        let longEdge = max(width, height)
        guard width.isFinite, height.isFinite, width >= 1, height >= 1 else { throw ProcessError.decodeFailed }
        do {
            let result = try JPEGTranscoder.encodeToBudget(
                maxPixelSize: Int(min(longEdge, CGFloat(self.maxLongEdgePx))),
                quality: self.jpegQuality,
                maxBytes: self.maxPayloadBytes)
            { maxPixelSize in
                let factor = min(1, CGFloat(maxPixelSize) / longEdge)
                let size = CGSize(
                    width: max(1, (width * factor).rounded()),
                    height: max(1, (height * factor).rounded()))
                let format = UIGraphicsImageRendererFormat()
                format.scale = 1
                format.opaque = true
                let rect = CGRect(origin: .zero, size: size)
                let resized = UIGraphicsImageRenderer(size: size, format: format).image { context in
                    context.cgContext.setFillColor(UIColor.white.cgColor)
                    context.cgContext.fill(rect)
                    image.draw(in: rect)
                }
                guard let pixels = resized.cgImage else { throw ProcessError.decodeFailed }
                return pixels
            }
            return result.data
        } catch let error as ProcessError {
            throw error
        } catch {
            throw ProcessError.encodeFailed
        }
    }
    #endif

    public static func processForUpload(data: Data) throws -> Data {
        try self.processForUploadWithImage(data: data).data
    }

    public static func processForUploadWithImage(data: Data) throws -> (data: Data, image: CGImage) {
        do {
            let result = try JPEGTranscoder.transcodeToJPEGWithImage(
                imageData: data,
                maxLongEdgePx: self.maxLongEdgePx,
                quality: self.jpegQuality,
                maxBytes: self.maxPayloadBytes)
            return (result.data, result.image)
        } catch JPEGTranscodeError.decodeFailed {
            throw ProcessError.notAnImage
        } catch JPEGTranscodeError.propertiesMissing {
            throw ProcessError.decodeFailed
        } catch {
            throw ProcessError.encodeFailed
        }
    }
}
