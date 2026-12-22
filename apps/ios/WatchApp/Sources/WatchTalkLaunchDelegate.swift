import Foundation
import Observation
import WatchKit
import WidgetKit

@MainActor
@Observable
final class WatchTalkLaunchDelegate: NSObject, WKApplicationDelegate {
    private(set) var request: WatchTalkComplication?

    func handle(_ userActivity: NSUserActivity) {
        guard let kind = userActivity.userInfo?[WidgetCenter.UserInfoKey.kind] as? String,
              let request = WatchTalkComplication(rawValue: kind)
        else { return }
        self.request = request
    }

    @discardableResult
    func takeRequest(_ expected: WatchTalkComplication = .talk) -> Bool {
        guard self.request == expected else { return false }
        self.request = nil
        return true
    }

    func applicationDidEnterBackground() {
        self.request = nil
    }
}
