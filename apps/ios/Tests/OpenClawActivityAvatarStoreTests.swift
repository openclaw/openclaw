import Foundation
import Testing
import UIKit
@testable import OpenClaw

@MainActor
struct OpenClawActivityAvatarStoreTests {
    @Test func `cached avatars skip pruning until directory changes`() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let files = AvatarFileManager()
        var store = OpenClawActivityAvatarStore(directory: directory, fileManager: files)
        let image = Self.image(.red)
        let storedName = store.store(image, key: "agent")
        let name = try #require(storedName)
        let url = directory.appendingPathComponent(name)
        let data = try Data(contentsOf: url)
        let modified = try url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
        #expect(store.store(Self.image(.red), key: "agent") == name)
        #expect(store.store(Self.image(.red), key: "agent") == name)
        print("avatar-prune clean-write-plus-two-hits enumerations=", files.enumerations)
        #expect(files.enumerations == 1)
        #expect(try Data(contentsOf: url) == data)
        #expect(try url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate == modified)

        let changedName = store.store(Self.image(.blue), key: "agent")
        let changed = try #require(changedName)
        #expect(changed != name)
        #expect(files.enumerations == 2)
        var restarted = OpenClawActivityAvatarStore(directory: directory, fileManager: files)
        #expect(restarted.store(image, key: "agent") == name)
        #expect(files.enumerations == 3)

        try FileManager.default.removeItem(at: directory)
        #expect(restarted.store(image, key: "agent") == name)
        #expect(files.enumerations == 4)
        #expect(UIImage(contentsOfFile: url.path) != nil)
    }

    @Test func `protected seventh avatar is pruned on the next eligible hit`() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let names = try Self.seedSeven(in: directory)
        let files = AvatarFileManager()
        var store = OpenClawActivityAvatarStore(directory: directory, fileManager: files)
        #expect(store.store(Self.image(.red), key: "old") == names.old)
        #expect(try FileManager.default.contentsOfDirectory(atPath: directory.path).count == 7)
        #expect(store.store(Self.image(.red), key: "recent") == names.recent)
        #expect(!FileManager.default.fileExists(atPath: directory.appendingPathComponent(names.old).path))
        #expect(try FileManager.default.contentsOfDirectory(atPath: directory.path).count == 6)
        #expect(store.store(Self.image(.red), key: "recent") == names.recent)
        #expect(files.enumerations == 2)
        #expect(UIImage(contentsOfFile: directory.appendingPathComponent(names.recent).path) != nil)
    }

    @Test(arguments: [false, true])
    func `failed cleanup is retried`(failRemoval: Bool) throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let names = try Self.seedSeven(in: directory)
        let files = AvatarFileManager()
        files.failListing = !failRemoval
        files.failRemoval = failRemoval
        var store = OpenClawActivityAvatarStore(directory: directory, fileManager: files)
        #expect(store.store(Self.image(.red), key: "recent") == names.recent)
        #expect(FileManager.default.fileExists(atPath: directory.appendingPathComponent(names.old).path))
        files.failListing = false
        files.failRemoval = false
        #expect(store.store(Self.image(.red), key: "recent") == names.recent)
        #expect(!FileManager.default.fileExists(atPath: directory.appendingPathComponent(names.old).path))
        #expect(store.store(Self.image(.red), key: "recent") == names.recent)
        #expect(files.enumerations == 2)
    }

    private static func image(_ color: UIColor) -> UIImage {
        UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { context in
            color.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
        }
    }

    private static func seedSeven(in directory: URL) throws -> (old: String, recent: String) {
        var store = OpenClawActivityAvatarStore(directory: directory)
        let storedOld = store.store(Self.image(.red), key: "old")
        let storedRecent = store.store(Self.image(.red), key: "recent")
        let old = try #require(storedOld)
        let recent = try #require(storedRecent)
        let files = FileManager.default
        try files.setAttributes(
            [.modificationDate: Date(timeIntervalSince1970: 1)],
            ofItemAtPath: directory.appendingPathComponent(old).path)
        for index in 0..<5 {
            let url = directory.appendingPathComponent("seed-" + String(index) + ".png")
            try Data([UInt8(index)]).write(to: url)
        }
        return (old, recent)
    }
}

private final class AvatarFileManager: FileManager, @unchecked Sendable {
    var enumerations = 0
    var failListing = false
    var failRemoval = false

    override func contentsOfDirectory(
        at url: URL,
        includingPropertiesForKeys keys: [URLResourceKey]?,
        options mask: FileManager.DirectoryEnumerationOptions = []) throws -> [URL]
    {
        self.enumerations += 1
        if self.failListing { throw CocoaError(.fileReadUnknown) }
        return try super.contentsOfDirectory(at: url, includingPropertiesForKeys: keys, options: mask)
    }

    override func removeItem(at url: URL) throws {
        if self.failRemoval { throw CocoaError(.fileWriteUnknown) }
        try super.removeItem(at: url)
    }
}
