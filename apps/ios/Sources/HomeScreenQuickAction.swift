import UIKit

enum HomeScreenQuickAction: String {
    case newChat = "ai.openclaw.quick-action.new-chat"
    case voiceInput = "ai.openclaw.quick-action.voice-input"
}

@MainActor
final class OpenClawSceneDelegate: NSObject, UIWindowSceneDelegate {
    func scene(_: UIScene, willConnectTo _: UISceneSession, options: UIScene.ConnectionOptions) {
        if let item = options.shortcutItem {
            _ = OpenClawAppModelRegistry.handleShortcutItem(item)
        }
    }

    func windowScene(
        _: UIWindowScene,
        performActionFor shortcutItem: UIApplicationShortcutItem,
        completionHandler: @escaping (Bool) -> Void)
    {
        completionHandler(OpenClawAppModelRegistry.handleShortcutItem(shortcutItem))
    }
}
