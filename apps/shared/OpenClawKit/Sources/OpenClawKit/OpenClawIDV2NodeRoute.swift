import Foundation
import Synchronization

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
struct OpenClawIDV2NodeRoute: Sendable {
    private typealias JSON = OpenClawIDCanonicalJSON
    private static let service = "ai.openclaw.openclaw-id-v2.node-route"
    private static let lock = Mutex(())

    let requestID: String
    private let read: @Sendable () -> String?
    private let write: @Sendable (String) throws -> Void

    init(enrollmentID: UUID) throws {
        try self.init(
            read: { GenericPasswordKeychainStore.loadString(service: Self.service, account: enrollmentID.uuidString) },
            write: { try Self.save($0, enrollmentID: enrollmentID) })
    }

    init(read: @escaping @Sendable () -> String?, write: @escaping @Sendable (String) throws -> Void) throws {
        self.requestID = try Self.decode(read()).requestID
        self.read = read
        self.write = write
    }

    static func forget(enrollmentID: UUID) {
        self.lock.withLock { _ in
            _ = GenericPasswordKeychainStore.delete(service: self.service, account: enrollmentID.uuidString)
        }
    }

    static func retain(_ requestID: String, enrollmentID: UUID) throws {
        try self.lock.withLock { _ in
            try self.save(OpenClawIDV2Relay.segment(requestID), enrollmentID: enrollmentID)
        }
    }

    private static func save(_ value: String, enrollmentID: UUID) throws {
        try GenericPasswordKeychainStore.saveStringResult(
            value, service: self.service, account: enrollmentID.uuidString).get()
    }

    private static func decode(_ value: String?) throws -> (requestID: String, checkpoint: JSON?) {
        guard let value else { throw OpenClawIDNodeEnrollmentError.invalidIdentity }
        guard value.hasPrefix("{") else { return try (OpenClawIDV2Relay.segment(value), nil) }
        let fields = try JSON.parse(Data(value.utf8)).fields(["requestId", "checkpoint"])
        return try (OpenClawIDV2Relay.segment(fields["requestId"]!.text()), fields["checkpoint"])
    }

    func accept(
        _ route: OpenClawIDV2Route,
        enrolled: OpenClawIDV2Route,
        assertCurrent: () throws -> Void,
        replacingWith replacement: UUID? = nil) throws
    {
        try Self.lock.withLock { _ in
            try Task.checkCancellation()
            let saved = try Self.decode(self.read())
            guard saved.requestID == self.requestID else { throw OpenClawIDNodeEnrollmentError.invalidIdentity }
            let checkpoint = saved.checkpoint ?? enrolled.checkpoint
            let fields = try checkpoint.fields(["bindingDigest", "routeDigest", "revision"])
            let revision = try fields["revision"]!.number()
            _ = try OpenClawIDNodeIdentity.decodeBase64URL(fields["routeDigest"]!.text(), count: 32)
            guard fields["bindingDigest"] == .string(enrolled.bindingDigest),
                  route.bindingDigest == enrolled.bindingDigest,
                  revision > enrolled.revision || checkpoint == enrolled.checkpoint,
                  route.revision > revision || route.checkpoint == checkpoint
            else { throw OpenClawIDNodeEnrollmentError.rollback }
            if route.revision == revision + 1 {
                let prior = try OpenClawIDV2Route.predecessor(text: route.text, bindingDigest: route.bindingDigest)
                guard prior == checkpoint else { throw OpenClawIDNodeEnrollmentError.rollback }
            }
            try assertCurrent()
            if let replacement {
                try Self.save(self.requestID, enrollmentID: replacement)
            } else if route.revision > revision {
                try self.write(JSON.object([
                    "requestId": .string(self.requestID), "checkpoint": route.checkpoint,
                ]).canonical)
            }
        }
    }
}
