import CryptoKit
import Foundation

public struct OpenClawComputerDisplayGeometry: Sendable, Equatable {
    public var originX: Double
    public var originY: Double
    public var widthPoints: Double
    public var heightPoints: Double

    public init(originX: Double, originY: Double, widthPoints: Double, heightPoints: Double) {
        self.originX = originX
        self.originY = originY
        self.widthPoints = widthPoints
        self.heightPoints = heightPoints
    }
}

public enum OpenClawComputerInputGeometry {
    public static func displayFrameId(
        displayID: UInt32,
        sourceWidth: Double,
        sourceHeight: Double,
        referenceWidth: Int,
        display: OpenClawComputerDisplayGeometry) -> String
    {
        let descriptor = [
            String(displayID),
            String(sourceWidth.bitPattern),
            String(sourceHeight.bitPattern),
            String(referenceWidth),
            String(display.originX.bitPattern),
            String(display.originY.bitPattern),
            String(display.widthPoints.bitPattern),
            String(display.heightPoints.bitPattern),
        ].joined(separator: "\u{0}")
        let digest = SHA256.hash(data: Data(descriptor.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
        return "display-frame:v1:\(digest)"
    }

    public static func isValidMappingGeometry(
        sourceWidth: Double,
        sourceHeight: Double,
        display: OpenClawComputerDisplayGeometry) -> Bool
    {
        guard sourceWidth.isFinite,
              sourceHeight.isFinite,
              display.originX.isFinite,
              display.originY.isFinite,
              display.widthPoints.isFinite,
              display.heightPoints.isFinite
        else {
            return false
        }
        return sourceWidth > 0 &&
            sourceHeight > 0 &&
            display.widthPoints > 0 &&
            display.heightPoints > 0
    }

    public static func capturedWidth(
        refWidth: Int?,
        sourceWidth: Double,
        sourceHeight: Double) -> Double
    {
        guard sourceWidth > 0 else { return 0 }
        let widthCap = refWidth.map { min(Double($0), sourceWidth) } ?? sourceWidth
        guard let refWidth, refWidth > 0, sourceHeight > 0 else { return widthCap }
        let cappedHeight = widthCap * sourceHeight / sourceWidth
        let longestEdge = max(widthCap, cappedHeight)
        let referenceWidth = Double(refWidth)
        guard longestEdge > referenceWidth else { return widthCap }
        return widthCap * referenceWidth / longestEdge
    }

    public static func mapReferencePointToGlobal(
        x: Double,
        y: Double,
        capturedWidthPixels: Double,
        display: OpenClawComputerDisplayGeometry) -> (x: Double, y: Double)
    {
        guard capturedWidthPixels > 0, display.widthPoints > 0 else {
            return (x: display.originX, y: display.originY)
        }
        let scale = display.widthPoints / capturedWidthPixels
        return (
            x: display.originX + x * scale,
            y: display.originY + y * scale)
    }

    public static func clampToDisplay(
        x: Double,
        y: Double,
        display: OpenClawComputerDisplayGeometry) -> (x: Double, y: Double)
    {
        let maxX = display.originX + max(0, display.widthPoints - 1)
        let maxY = display.originY + max(0, display.heightPoints - 1)
        return (
            x: min(max(x, display.originX), maxX),
            y: min(max(y, display.originY), maxY))
    }
}
