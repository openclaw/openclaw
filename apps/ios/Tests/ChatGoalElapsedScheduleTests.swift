import Foundation
import SwiftUI
import Testing
@testable import OpenClawChatUI

struct ChatGoalElapsedScheduleTests {
    @Test func `ticks at displayed second and minute boundaries`() {
        let start = Date(timeIntervalSince1970: 1000.25)
        let schedule = ChatGoalElapsedSchedule(start: start)
        let opened = start.addingTimeInterval(58.5)
        let dates = schedule.entries(from: opened, mode: .normal).prefix(4)
        #expect(dates.map { $0.timeIntervalSince(start) } == [58.5, 59, 60, 120])

        let reopened = start.addingTimeInterval(47 * 60 + 11.5)
        let next = schedule.entries(from: reopened, mode: .normal).prefix(2)
        #expect(Array(next) == [reopened, start.addingTimeInterval(48 * 60)])
    }
}
