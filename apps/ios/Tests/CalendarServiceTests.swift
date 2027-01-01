import EventKit
import Testing
@testable import OpenClaw

struct CalendarServiceTests {
    @Test(arguments: [nil, "Team"] as [String?])
    func `missing calendar ID rejects the event even when another destination is available`(title: String?) {
        let store = DestinationStore()
        #expect {
            try CalendarService.resolveCalendar(store: store, calendarId: "missing", calendarTitle: title)
        } throws: { error in
            error.localizedDescription == "CALENDAR_NOT_FOUND: could not resolve calendar id missing. " +
                "Use a current ID, or omit calendarId to choose by title or use the default calendar."
        }
    }

    @Test func `calendar ID takes precedence and an omitted ID permits title or default`() throws {
        let store = DestinationStore()
        let byID = try CalendarService.resolveCalendar(store: store, calendarId: " home ", calendarTitle: "Team")
        let byTitle = try CalendarService.resolveCalendar(store: store, calendarId: " ", calendarTitle: "team")
        let byDefault = try CalendarService.resolveCalendar(store: store, calendarId: nil, calendarTitle: nil)
        #expect(byID === store.home)
        #expect(byTitle === store.team)
        #expect(byDefault === store.home)
    }
}

private final class DestinationStore: EKEventStore {
    lazy var home = EKCalendar(for: .event, eventStore: self)
    lazy var team: EKCalendar = {
        let calendar = EKCalendar(for: .event, eventStore: self)
        calendar.title = "Team"
        return calendar
    }()

    override func calendar(withIdentifier identifier: String) -> EKCalendar? {
        identifier == "home" ? self.home : nil
    }

    override func calendars(for entityType: EKEntityType) -> [EKCalendar] {
        [self.team]
    }

    override var defaultCalendarForNewEvents: EKCalendar? {
        self.home
    }
}
