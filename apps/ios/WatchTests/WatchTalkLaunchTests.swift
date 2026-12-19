import Foundation
import Testing
import WidgetKit
@testable import OpenClawWatchApp

@MainActor
struct WatchTalkLaunchTests {
    @Test
    func `chat and dictate never start voice and are consumed only once`() {
        let delegate = WatchTalkLaunchDelegate()
        let activity = NSUserActivity(activityType: "test.widget-interaction")
        for action in [WatchTalkComplication.chat, .dictate] {
            activity.userInfo = [WidgetCenter.UserInfoKey.kind: action.rawValue]
            delegate.handle(activity)
            #expect(!delegate.takeRequest())
            #expect(delegate.request == action)
            #expect(delegate.takeRequest(action))
            #expect(!delegate.takeRequest(action))
            delegate.handle(activity)
            delegate.applicationDidEnterBackground()
            #expect(delegate.request == nil)
        }
    }

    @Test
    func `latest complication replaces an unconsumed launch`() {
        let delegate = WatchTalkLaunchDelegate()
        let activity = NSUserActivity(activityType: "test.widget-interaction")
        activity.userInfo = [WidgetCenter.UserInfoKey.kind: "OpenClawWatchDictate"]
        delegate.handle(activity)
        activity.userInfo = [WidgetCenter.UserInfoKey.kind: "OpenClawWatchChat"]
        delegate.handle(activity)
        #expect(!delegate.takeRequest(.dictate))
        #expect(delegate.takeRequest(.chat))
    }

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
