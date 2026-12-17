import Testing
import UserNotifications
@testable import OpenClaw

@MainActor
struct TestNotificationActionTests {
    @Test func `known permission denial shows recovery without requesting or queueing`() async {
        let center = NotificationSendProbe(status: .denied)
        let outcome = await TestNotificationAction.send(using: NotificationManager(makeCenter: { center }))

        #expect(outcome == .error(.permissionDenied))
        var snapshot = DashboardNotificationsSnapshot(permission: "granted", test: .pending)
        snapshot.finishTest(outcome)
        #expect(snapshot.permission == "denied")
        #expect(snapshot.test == outcome)
        #expect(center.statusReads == 1)
        #expect(center.requests.isEmpty)
        #expect(center.enqueued.isEmpty)
    }

    @Test(arguments: [true, false])
    func `a declined authorization request is distinct from a request error`(declined: Bool) async {
        let center = NotificationSendProbe(
            status: .notDetermined,
            authorization: declined ? .success(false) : .failure(.synthetic))
        let outcome = await TestNotificationAction.send(using: NotificationManager(makeCenter: { center }))

        #expect(outcome == .error(declined ? .permissionDenied : .failed))
        var snapshot = DashboardNotificationsSnapshot(permission: "notDetermined", test: .pending)
        snapshot.finishTest(outcome)
        #expect(snapshot.permission == (declined ? "denied" : "notDetermined"))
        #expect(snapshot.test == outcome)
        #expect(center.statusReads == 1)
        #expect(center.requests == [[.alert, .sound, .badge]])
        #expect(center.enqueued.isEmpty)
    }

    @Test func `an unavailable or cancelled send gives neutral recovery`() async {
        let unavailable = await TestNotificationAction.send(using: NotificationManager(makeCenter: { nil }))
        let center = NotificationSendProbe(status: .denied, cancelAfterStatus: true)
        let cancelled = await Task { @MainActor in
            await TestNotificationAction.send(using: NotificationManager(makeCenter: { center }))
        }.value

        #expect(unavailable == .error(.failed))
        #expect(cancelled == unavailable)
        #expect(center.statusReads == 1)
        #expect(center.requests.isEmpty)
        #expect(center.enqueued.isEmpty)
    }

    @Test(arguments: [true, false])
    func `authorized test sends attempt exactly one enqueue and errors stay neutral`(accepted: Bool) async {
        let center = NotificationSendProbe(status: .authorized, acceptsEnqueue: accepted)
        let outcome = await TestNotificationAction.send(using: NotificationManager(makeCenter: { center }))

        #expect(outcome == (accepted ? .sent : .error(.failed)))
        var snapshot = DashboardNotificationsSnapshot(permission: "granted", test: .pending)
        snapshot.finishTest(outcome)
        #expect(snapshot.permission == "granted")
        #expect(snapshot.test == outcome)
        #expect(center.statusReads == 1)
        #expect(center.requests.isEmpty)
        #expect(center.enqueued.count == 1)
        #expect(center.enqueued.first?.content.title == "OpenClaw")
        #expect(center.enqueued.first?.content.body == "Test notification")
    }
}

@MainActor
private final class NotificationSendProbe: NotificationSendCenter {
    enum Failure: Error { case synthetic }

    private let status: UNAuthorizationStatus
    private let authorization: Result<Bool, Failure>
    private let acceptsEnqueue: Bool
    private let cancelAfterStatus: Bool
    private(set) var statusReads = 0
    private(set) var requests: [UNAuthorizationOptions] = []
    private(set) var enqueued: [UNNotificationRequest] = []

    init(
        status: UNAuthorizationStatus,
        authorization: Result<Bool, Failure> = .failure(.synthetic),
        acceptsEnqueue: Bool = true,
        cancelAfterStatus: Bool = false)
    {
        self.status = status
        self.authorization = authorization
        self.acceptsEnqueue = acceptsEnqueue
        self.cancelAfterStatus = cancelAfterStatus
    }

    func authorizationStatus() async -> UNAuthorizationStatus {
        self.statusReads += 1
        if self.cancelAfterStatus {
            withUnsafeCurrentTask { $0?.cancel() }
        }
        return self.status
    }

    func requestAuthorization(options: UNAuthorizationOptions) async throws -> Bool {
        self.requests.append(options)
        return try self.authorization.get()
    }

    func enqueue(_ request: sending UNNotificationRequest) async throws {
        self.enqueued.append(request)
        if !self.acceptsEnqueue { throw Failure.synthetic }
    }
}
