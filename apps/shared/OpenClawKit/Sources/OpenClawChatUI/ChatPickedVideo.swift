import AVFoundation
import Foundation

/// A movie picked from Photos can be re-encoded. The Files picker always sends original bytes.
enum ChatPickedVideo {
    enum PreparationError: Error {
        case tooLarge(bytes: Int)
        case exportUnavailable
    }

    /// Returns a temporary MP4 owned by the caller, or nil when the original fits.
    static func compressedCopy(of url: URL, maxBytes: Int) async throws -> URL? {
        let values = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        guard values.isRegularFile == true, let originalBytes = values.fileSize else {
            throw PreparationError.exportUnavailable
        }
        guard originalBytes > maxBytes else { return nil }
        guard maxBytes > 0 else { throw PreparationError.tooLarge(bytes: originalBytes) }

        let asset = AVURLAsset(url: url)
        var exceededLimit = false
        // Start at 1080p to keep text in screen recordings readable. If it cannot fit, try 720p.
        for preset in [AVAssetExportPreset1920x1080, AVAssetExportPreset1280x720] {
            try Task.checkCancellation()
            guard let exporter = AVAssetExportSession(asset: asset, presetName: preset),
                  exporter.supportedFileTypes.contains(.mp4) else { continue }
            exporter.fileLengthLimit = Int64(maxBytes)
            let output = FileManager.default.temporaryDirectory
                .appendingPathComponent(UUID().uuidString).appendingPathExtension("mp4")
            var keep = false
            defer {
                if !keep {
                    try? FileManager.default.removeItem(at: output)
                }
            }
            try await exporter.export(to: output, as: .mp4)
            // AVFoundation treats fileLengthLimit as a target, not a guarantee.
            guard let bytes = try output.resourceValues(forKeys: [.fileSizeKey]).fileSize, bytes > 0 else {
                throw PreparationError.exportUnavailable
            }
            if bytes <= maxBytes {
                keep = true
                return output
            }
            exceededLimit = true
        }
        if exceededLimit {
            throw PreparationError.tooLarge(bytes: originalBytes)
        }
        throw PreparationError.exportUnavailable
    }
}
