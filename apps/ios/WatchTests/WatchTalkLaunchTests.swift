import Foundation
import Testing
import WidgetKit
@testable import OpenClawWatchApp

@MainActor
struct WatchTalkLaunchTests {
    @Test
    func `complication requests Talk once and drops requests on backgrounding`() {
        let delegate = WatchTalkLaunchDelegate()
        let activity = NSUserActivity(activityType: "test.widget-interaction")
        activity.userInfo = [WidgetCenter.UserInfoKey.kind: "OpenClawWatchTalk"]

        #expect(!delegate.takeRequest())
        delegate.handle(activity)
        delegate.handle(activity)
        #expect(delegate.takeRequest())
        #expect(!delegate.takeRequest())

        delegate.handle(activity)
        delegate.applicationDidEnterBackground()
        #expect(!delegate.takeRequest())

        delegate.handle(activity)
        #expect(delegate.takeRequest())
    }

    @Test
    func `unrelated activity does not request Talk`() {
        let delegate = WatchTalkLaunchDelegate()
        let activity = NSUserActivity(activityType: "test.widget-interaction")
        delegate.handle(activity)
        activity.userInfo = [WidgetCenter.UserInfoKey.kind: "OtherWidget"]
        delegate.handle(activity)
        #expect(!delegate.takeRequest())
    }
}
