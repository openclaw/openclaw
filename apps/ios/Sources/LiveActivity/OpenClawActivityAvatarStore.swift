import Foundation
import UIKit

/// The agent's avatar for the Live Activity. ActivityKit carries no images, so the app writes a small
/// copy into the app group container and the widget reads it by file name.
struct OpenClawActivityAvatarStore {
    private let avatarDirectory: URL?
    private let fileManager: FileManager
    private var directoryIsWithinLimit = false

    init(directory: URL? = Self.directory, fileManager: FileManager = .default) {
        self.avatarDirectory = directory
        self.fileManager = fileManager
    }

    /// The largest avatar the activity draws is 28 pt; 3x covers every iPhone.
    static let pixelSize: CGFloat = 84

    static var directory: URL? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "OpenClawAppGroupIdentifier") as? String,
              !group.isEmpty,
              let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
        else { return nil }
        return container.appendingPathComponent("LiveActivityAvatars", isDirectory: true)
    }

    static func image(named file: String?) -> UIImage? {
        guard let file, isValidFileName(file), let url = self.directory?.appendingPathComponent(file) else {
            return nil
        }
        return UIImage(contentsOfFile: url.path)
    }

    /// Writes the avatar under a name derived from its pixels, so a new avatar gets a new name and
    /// the widget never shows a stale file. Returns the file name, or nil when there is no container.
    @MainActor
    @discardableResult
    mutating func store(_ image: UIImage, key: String) -> String? {
        guard let directory = self.avatarDirectory else { return nil }
        let size = CGSize(width: Self.pixelSize, height: Self.pixelSize)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = false
        let thumbnail = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            let source = image.size
            let scale = max(size.width / max(source.width, 1), size.height / max(source.height, 1))
            let drawn = CGSize(width: source.width * scale, height: source.height * scale)
            image.draw(in: CGRect(
                x: (size.width - drawn.width) / 2,
                y: (size.height - drawn.height) / 2,
                width: drawn.width,
                height: drawn.height))
        }
        guard let data = thumbnail.pngData() else { return nil }
        let file = "\(Self.safeKey(key))-\(Self.digest(data)).png"
        let url = directory.appendingPathComponent(file)
        do {
            try self.fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
            if !self.fileManager.fileExists(atPath: url.path) {
                self.directoryIsWithinLimit = false
                try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            } else if self.directoryIsWithinLimit {
                return file
            }
            self.directoryIsWithinLimit = self.prune(keeping: file, in: directory)
            return file
        } catch {
            self.directoryIsWithinLimit = false
            return nil
        }
    }

    static func isValidFileName(_ file: String) -> Bool {
        !file.isEmpty && !file.contains("/") && !file.hasPrefix(".")
    }

    private static func safeKey(_ key: String) -> String {
        let allowed = CharacterSet.alphanumerics
        let scalars = key.unicodeScalars.map { allowed.contains($0) ? Character($0) : "-" }
        return String(String(scalars).prefix(40))
    }

    /// FNV-1a: stable across launches, unlike `Hasher`.
    private static func digest(_ data: Data) -> String {
        var hash: UInt64 = 0xCBF2_9CE4_8422_2325
        for byte in data {
            hash ^= UInt64(byte)
            hash = hash &* 0x0000_0100_0000_01B3
        }
        return String(hash, radix: 16)
    }

    /// Keeps the folder to the few avatars a live activity can still reference.
    private func prune(keeping file: String, in directory: URL) -> Bool {
        guard let files = try? self.fileManager.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.contentModificationDateKey])
        else { return false }
        guard files.count > 6 else { return true }
        var remainingCount = files.count
        let sorted = files.sorted {
            let lhs = (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ??
                .distantPast
            let rhs = (try? $1.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ??
                .distantPast
            return lhs > rhs
        }
        for url in sorted.dropFirst(6) where url.lastPathComponent != file {
            if (try? self.fileManager.removeItem(at: url)) != nil {
                remainingCount -= 1
            }
        }
        return remainingCount <= 6
    }
}
