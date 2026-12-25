import EventKit
import Foundation
import OpenClawKit

final class RemindersService: RemindersServicing {
    private let reminderAuthorizationStatus: @Sendable () -> EKAuthorizationStatus

    init(
        reminderAuthorizationStatus: @escaping @Sendable () -> EKAuthorizationStatus = {
            EKEventStore.authorizationStatus(for: .reminder)
        })
    {
        self.reminderAuthorizationStatus = reminderAuthorizationStatus
    }

    func list(params: OpenClawRemindersListParams) async throws -> OpenClawRemindersListPayload {
        let status = self.reminderAuthorizationStatus()
        guard DevicePermissionStatusMap.eventKitRead(status) == .granted else {
            throw Self.error(1, "REMINDERS_PERMISSION_REQUIRED: grant Reminders permission")
        }

        let store = EKEventStore()
        let limit = max(1, min(params.limit ?? 50, 500))
        let statusFilter = params.status ?? .incomplete

        let predicate = store.predicateForReminders(in: nil)
        let payload: [OpenClawReminderPayload] = await withCheckedContinuation { cont in
            store.fetchReminders(matching: predicate) { items in
                let formatter = ISO8601DateFormatter()
                let filtered = (items ?? []).filter { reminder in
                    switch statusFilter {
                    case .all:
                        true
                    case .completed:
                        reminder.isCompleted
                    case .incomplete:
                        !reminder.isCompleted
                    }
                }
                let payload = filtered.prefix(limit).map { reminder in
                    Self.payload(from: reminder, formatter: formatter)
                }
                cont.resume(returning: payload)
            }
        }

        return OpenClawRemindersListPayload(reminders: payload)
    }

    func add(params: OpenClawRemindersAddParams) async throws -> OpenClawRemindersAddPayload {
        let status = self.reminderAuthorizationStatus()
        guard DevicePermissionStatusMap.eventKitWrite(status) == .granted else {
            throw Self.error(2, "REMINDERS_PERMISSION_REQUIRED: grant Reminders permission")
        }

        let store = EKEventStore()
        let title = params.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else {
            throw Self.error(3, "REMINDERS_INVALID: title required")
        }

        let reminder = EKReminder(eventStore: store)
        reminder.title = title
        if let notes = params.notes?.trimmingCharacters(in: .whitespacesAndNewlines), !notes.isEmpty {
            reminder.notes = notes
        }
        reminder.calendar = try Self.resolveList(
            store: store,
            listId: params.listId,
            listName: params.listName)

        try Self.applyDueISO(params.dueISO, to: reminder)

        try store.save(reminder, commit: true)

        return OpenClawRemindersAddPayload(reminder: Self.payload(from: reminder, formatter: ISO8601DateFormatter()))
    }

    static func payload(from reminder: EKReminder, formatter: ISO8601DateFormatter) -> OpenClawReminderPayload {
        let due = reminder.dueDateComponents?.date
        return OpenClawReminderPayload(
            identifier: reminder.calendarItemIdentifier,
            title: reminder.title,
            dueISO: due.map { formatter.string(from: $0) },
            completed: reminder.isCompleted,
            listName: reminder.calendar.title,
            notes: reminder.notes)
    }

    static func applyDueISO(
        _ rawDueISO: String?,
        to reminder: EKReminder,
        timeZone: TimeZone = .current) throws
    {
        guard let dueISO = rawDueISO?.trimmingCharacters(in: .whitespacesAndNewlines), !dueISO.isEmpty else {
            return
        }
        guard let dueDate = OpenClawISO8601.date(from: dueISO) else {
            throw Self.error(4, "REMINDERS_INVALID: dueISO must be ISO-8601")
        }

        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        var components = calendar.dateComponents(
            [.year, .month, .day, .hour, .minute, .second],
            from: dueDate)
        components.calendar = calendar
        components.timeZone = timeZone
        let offset = timeZone.secondsFromGMT(for: dueDate)
        if let reconstructed = components.date, timeZone.secondsFromGMT(for: reconstructed) != offset {
            // Pin the offset when the named zone resolves a repeated wall time to its other occurrence.
            components.timeZone = TimeZone(secondsFromGMT: offset)
        }
        // Setting the due date can shift a repeated-hour start. Assign the matching start last.
        reminder.dueDateComponents = components
        reminder.startDateComponents = components
        if components.timeZone != timeZone {
            reminder.addAlarm(EKAlarm(relativeOffset: 0))
        } else {
            reminder.addAlarm(EKAlarm(absoluteDate: dueDate))
        }
    }

    static func resolveList(
        store: EKEventStore,
        listId: String?,
        listName: String?) throws -> EKCalendar
    {
        if let id = listId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty {
            guard let calendar = store.calendar(withIdentifier: id) else {
                throw self.error(
                    5,
                    "REMINDERS_LIST_NOT_FOUND: could not resolve list id \(id). " +
                        "Use a current ID, or omit listId to choose by name or use the default list.")
            }
            return calendar
        }

        if let title = listName?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            if let calendar = store.calendars(for: .reminder).first(where: {
                $0.title.compare(title, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
            }) {
                return calendar
            }
            throw Self.error(5, "REMINDERS_LIST_NOT_FOUND: no list named \(title)")
        }

        if let fallback = store.defaultCalendarForNewReminders() {
            return fallback
        }

        throw Self.error(6, "REMINDERS_LIST_NOT_FOUND: no default list")
    }

    private static func error(_ code: Int, _ message: String) -> NSError {
        NSError(domain: "Reminders", code: code, userInfo: [NSLocalizedDescriptionKey: message])
    }
}
