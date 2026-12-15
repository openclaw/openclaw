import Foundation
import Observation
import WatchKit
import WidgetKit

@MainActor
@Observable
final class WatchTalkLaunchDelegate: NSObject, WKApplicationDelegate {
    private(set) var hasRequest = false

    func handle(_ userActivity: NSUserActivity) {
        guard userActivity.userInfo?[WidgetCenter.UserInfoKey.kind] as? String == WatchTalkComplication.kind
        else { return }
        self.hasRequest = true
    }

    func takeRequest() -> Bool {
        guard self.hasRequest else { return false }
        self.hasRequest = false
        return true
    }

    func applicationDidEnterBackground() {
        self.hasRequest = false
    }
}
