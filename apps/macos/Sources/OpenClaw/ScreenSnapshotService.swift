import AppKit
import Foundation
import OpenClawKit
@preconcurrency import ScreenCaptureKit

struct ScreenSnapshotResult: Sendable {
    let data: Data
    let format: OpenClawScreenSnapshotFormat
    let width: Int
    let height: Int
    let displayFrameId: String
}

@MainActor
enum ScreenCaptureSupport {
    static func requirePermission() async throws {
        if let error = await PermissionManager.missingPermissions([.screenRecording]) { throw error }
    }

    static func display(
        at index: Int?,
        noDisplays: any Error,
        invalidIndex: (Int) -> any Error) async throws -> SCDisplay
    {
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.current
        } catch {
            throw PermissionManager.screenCaptureFailure(error)
        }
        let displays = content.displays.sorted { $0.displayID < $1.displayID }
        guard !displays.isEmpty else { throw noDisplays }
        let index = index ?? 0
        guard displays.indices.contains(index) else { throw invalidIndex(index) }
        return displays[index]
    }
}

struct ScreenCaptureDisplayGeometry {
    let displayID: CGDirectDisplayID
    let geometry: OpenClawComputerDisplayGeometry
    let sourceWidth: Double
    let sourceHeight: Double

    init(display: SCDisplay, noDisplays: any Error) throws {
        let bounds = CGDisplayBounds(display.displayID)
        self.displayID = display.displayID
        self.geometry = OpenClawComputerDisplayGeometry(
            originX: bounds.origin.x,
            originY: bounds.origin.y,
            widthPoints: bounds.width,
            heightPoints: bounds.height)
        self.sourceWidth = Double(display.width)
        self.sourceHeight = Double(display.height)
        // A display can disappear after ScreenCaptureKit enumerates it.
        guard OpenClawComputerInputGeometry.isValidMappingGeometry(
            sourceWidth: self.sourceWidth,
            sourceHeight: self.sourceHeight,
            display: self.geometry)
        else { throw noDisplays }
    }

    func frameId(referenceWidth: Int) -> String {
        OpenClawComputerInputGeometry.displayFrameId(
            displayID: self.displayID,
            sourceWidth: self.sourceWidth,
            sourceHeight: self.sourceHeight,
            referenceWidth: referenceWidth,
            display: self.geometry)
    }
}

@MainActor
final class ScreenSnapshotService {
    enum ScreenSnapshotError: LocalizedError {
        case noDisplays
        case invalidScreenIndex(Int)
        case captureFailed(String)
        case encodeFailed(String)

        var errorDescription: String? {
            switch self {
            case .noDisplays:
                "No displays available for screen snapshot"
            case let .invalidScreenIndex(idx):
                "Invalid screen index \(idx)"
            case let .captureFailed(message), let .encodeFailed(message):
                message
            }
        }
    }

    /// CGImage is immutable; this value owns its retained image and immutable metadata.
    /// No mutable AppKit bitmap or capture session crosses the executor boundary.
    nonisolated struct CapturedFrame: @unchecked Sendable {
        let image: CGImage
        let displayFrameId: String
    }

    func snapshot(
        screenIndex: Int?,
        maxWidth: Int?,
        quality: Double?,
        format: OpenClawScreenSnapshotFormat?,
        checkScopeAllowed: @MainActor () throws -> Void) async throws
        -> ScreenSnapshotResult
    {
        let format = format ?? .jpeg
        let maxWidth = maxWidth.flatMap { $0 > 0 ? $0 : nil } ?? (format == .png ? 900 : 1600)
        let quality = min(1.0, max(0.05, quality ?? 0.72))
        let frame = try await Self.captureFrame(
            screenIndex: screenIndex, maxWidth: maxWidth, checkScopeAllowed: checkScopeAllowed)
        return try await Task.detached {
            try Self.encodeFrame(frame, format, quality)
        }.value
    }

    private static var capturesInProgress = 0
    static var isCapturingFrame: Bool {
        self.capturesInProgress > 0
    }

    private static func captureFrame(
        screenIndex: Int?,
        maxWidth: Int,
        checkScopeAllowed: @MainActor () throws -> Void) async throws -> CapturedFrame
    {
        try await ScreenCaptureSupport.requirePermission()
        let display = try await ScreenCaptureSupport.display(
            at: screenIndex,
            noDisplays: ScreenSnapshotError.noDisplays,
            invalidIndex: ScreenSnapshotError.invalidScreenIndex)
        let displayFrameId = try Self.displayFrameId(
            for: display,
            referenceWidth: maxWidth)

        // ScreenCaptureKit needs explicit exclusions as well as NSWindow's sharing policy.
        self.capturesInProgress += 1
        defer { self.capturesInProgress -= 1 }
        let content = try await SCShareableContent.current
        let excludedApplications = ApprovalPromptState.shared.isPending ? content.applications.filter {
            $0.processID == ProcessInfo.processInfo.processIdentifier
        } : []
        let excludesApplication = !excludedApplications.isEmpty
        try ApprovalPromptState.shared.checkScreenCapture(excludesApplication: excludesApplication)
        let filter: SCContentFilter
        if excludesApplication {
            filter = SCContentFilter(
                display: display,
                excludingApplications: excludedApplications,
                exceptingWindows: [])
        } else {
            let cursorNumber = ComputerAgentCursor.windowNumber
            let cursor = content.windows.filter { Int($0.windowID) == cursorNumber }
            filter = SCContentFilter(display: display, excludingWindows: cursor)
        }
        let config = SCStreamConfiguration()
        let targetSize = Self.targetSize(
            width: display.width,
            height: display.height,
            maxWidth: maxWidth)
        config.width = targetSize.width
        config.height = targetSize.height
        config.showsCursor = true

        // Display discovery suspends. Check access again at the capture boundary.
        try checkScopeAllowed()
        let cgImage: CGImage
        do {
            cgImage = try await SCScreenshotManager.captureImage(
                contentFilter: filter,
                configuration: config)
        } catch {
            throw PermissionManager.screenCaptureFailure(error)
        }
        // Reject a prompt that appeared after enumeration unless its app was excluded.
        try ApprovalPromptState.shared.checkScreenCapture(excludesApplication: excludesApplication)
        // Geometry is part of the coordinate contract. If it changed while the
        // pixels were captured, no stable frame exists to authorize later input.
        let finalDisplayFrameId = try Self.displayFrameId(
            for: display,
            referenceWidth: maxWidth)
        guard displayFrameId == finalDisplayFrameId else {
            throw ScreenSnapshotError.captureFailed("display changed during screen capture")
        }

        return CapturedFrame(image: cgImage, displayFrameId: displayFrameId)
    }

    nonisolated static func encodeFrame(
        _ frame: CapturedFrame,
        _ format: OpenClawScreenSnapshotFormat,
        _ quality: Double) throws -> ScreenSnapshotResult
    {
        let bitmap = NSBitmapImageRep(cgImage: frame.image)
        let encoding: (NSBitmapImageRep.FileType, [NSBitmapImageRep.PropertyKey: Any]) = switch format {
        case .png: (.png, [:])
        case .jpeg: (.jpeg, [.compressionFactor: quality])
        }
        guard let data = bitmap.representation(
            using: encoding.0,
            properties: encoding.1)
        else {
            throw ScreenSnapshotError.encodeFailed("\(format.rawValue) encode failed")
        }

        return ScreenSnapshotResult(
            data: data,
            format: format,
            width: frame.image.width,
            height: frame.image.height,
            displayFrameId: frame.displayFrameId)
    }

    private static func displayFrameId(
        for display: SCDisplay,
        referenceWidth: Int) throws -> String
    {
        try ScreenCaptureDisplayGeometry(display: display, noDisplays: ScreenSnapshotError.noDisplays)
            .frameId(referenceWidth: referenceWidth)
    }

    private static func targetSize(width: Int, height: Int, maxWidth: Int) -> (width: Int, height: Int) {
        guard width > 0, height > 0, width > maxWidth else {
            return (width: width, height: height)
        }
        let scale = Double(maxWidth) / Double(width)
        let targetHeight = max(1, Int((Double(height) * scale).rounded()))
        return (width: maxWidth, height: targetHeight)
    }
}
