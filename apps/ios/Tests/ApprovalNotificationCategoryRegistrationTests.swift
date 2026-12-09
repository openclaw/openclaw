import Synchronization
import Testing
import UserNotifications
@testable import OpenClaw

struct ApprovalNotificationCategoryRegistrationTests {
    enum Drift: CaseIterable, Sendable {
        case execActionIdentifier
        case pluginActionTitle
        case execActionOptions
        case pluginCategoryOptions
        case missingPlugin
    }

    @Test func `matching approval categories do not rewrite existing set`() throws {
        let writeCount = try Self.register(existing: Set([
            Self.exec(), Self.plugin(), Self.watch(), Self.unrelated(),
        ]))

        #expect(writeCount == 0)
    }

    @Test func `stale approval categories are repaired without replacing other categories`() throws {
        for drift in Drift.allCases {
            var existing: Set<UNNotificationCategory> = [Self.watch(), Self.unrelated()]
            existing.insert(drift == .execActionIdentifier ? Self.exec(actionID: "legacy.review") :
                Self.exec(actionOptions: drift == .execActionOptions ? [] : [.foreground]))
            if drift != .missingPlugin {
                existing.insert(Self.plugin(
                    title: drift == .pluginActionTitle ? "Legacy Review" : "Review",
                    categoryOptions: drift == .pluginCategoryOptions ? [.customDismissAction] : []))
            }

            let writeCount = try Self.register(existing: existing) { written in
                let expected = [Self.exec(), Self.plugin(), Self.watch(), Self.unrelated()]
                #expect(written.count == expected.count)
                #expect(Set(written.map(\.identifier)) == Set(expected.map(\.identifier)))
                for category in expected {
                    let actual = written.first { $0.identifier == category.identifier }
                    #expect(actual != nil)
                    guard let actual else { continue }
                    #expect(actual.options == category.options)
                    #expect(actual.intentIdentifiers == category.intentIdentifiers)
                    #expect(actual.actions.map(\.identifier) == category.actions.map(\.identifier))
                    #expect(actual.actions.map(\.title) == category.actions.map(\.title))
                    #expect(actual.actions.map(\.options) == category.actions.map(\.options))
                }
            }
            #expect(writeCount == 1)
        }
    }

    private static func register(
        existing: Set<UNNotificationCategory>,
        onWrite: @escaping @Sendable (Set<UNNotificationCategory>) -> Void = { _ in }) throws -> Int
    {
        let probe = CategoryRegistrationProbe()
        ApprovalNotificationBridge.registerCategories(
            getCategories: { probe.recordRead($0) },
            setCategories: {
                probe.recordWrite()
                onWrite($0)
            })

        #expect(probe.readCount == 1)
        #expect(probe.writeCount == 0)
        let respond = try #require(probe.takeReadCompletion())
        respond(existing)
        return probe.writeCount
    }

    private static func exec(
        actionID: String = "openclaw.exec-approval.review",
        actionOptions: UNNotificationActionOptions = [.foreground]) -> UNNotificationCategory
    {
        UNNotificationCategory(
            identifier: "openclaw.exec-approval",
            actions: [UNNotificationAction(identifier: actionID, title: "Review", options: actionOptions)],
            intentIdentifiers: [],
            options: [])
    }

    private static func plugin(
        title: String = "Review",
        categoryOptions: UNNotificationCategoryOptions = []) -> UNNotificationCategory
    {
        UNNotificationCategory(
            identifier: "openclaw.plugin-approval",
            actions: [UNNotificationAction(
                identifier: "openclaw.plugin-approval.review",
                title: title,
                options: [.foreground])],
            intentIdentifiers: [],
            options: categoryOptions)
    }

    private static func watch() -> UNNotificationCategory {
        UNNotificationCategory(
            identifier: "openclaw.watch.prompt.category.r4-fixture",
            actions: [UNNotificationAction(identifier: "watch.remove", title: "Remove", options: [.destructive])],
            intentIdentifiers: [],
            options: [])
    }

    private static func unrelated() -> UNNotificationCategory {
        UNNotificationCategory(
            identifier: "r4.fixture.unrelated",
            actions: [UNNotificationAction(identifier: "fixture.open", title: "Open", options: [.foreground])],
            intentIdentifiers: [],
            options: [.customDismissAction])
    }
}

private final class CategoryRegistrationProbe: Sendable {
    typealias Categories = Set<UNNotificationCategory>
    typealias ReadCompletion = @Sendable (Categories) -> Void

    private struct State {
        var readCount = 0
        var pendingRead: ReadCompletion?
        var writeCount = 0
    }

    private let state = Mutex(State())

    var readCount: Int {
        self.state.withLock { $0.readCount }
    }

    var writeCount: Int {
        self.state.withLock { $0.writeCount }
    }

    func recordRead(_ completion: @escaping ReadCompletion) {
        self.state.withLock {
            $0.readCount += 1
            $0.pendingRead = completion
        }
    }

    func takeReadCompletion() -> ReadCompletion? {
        self.state.withLock {
            let completion = $0.pendingRead
            $0.pendingRead = nil
            return completion
        }
    }

    func recordWrite() {
        self.state.withLock { $0.writeCount += 1 }
    }
}
