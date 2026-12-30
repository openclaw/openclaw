import Foundation

public enum PhotoCapture {
    public static func transcodeJPEGForGateway(
        rawData: Data,
        maxWidthPx: Int,
        quality: Double,
        maxPayloadBytes: Int = 5 * 1024 * 1024) throws -> (data: Data, widthPx: Int, heightPx: Int)
    {
        let maxEncodedBytes = (maxPayloadBytes / 4) * 3
        return try JPEGTranscoder.transcodeToJPEG(
            imageData: rawData,
            maxWidthPx: maxWidthPx,
            quality: quality,
            maxBytes: maxEncodedBytes)
    }
}
