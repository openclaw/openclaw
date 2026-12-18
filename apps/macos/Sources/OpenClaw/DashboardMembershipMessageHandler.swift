import Foundation
import WebKit

typealias DashboardMembershipSigner = @MainActor @Sendable (Data) throws -> Data

@MainActor
final class DashboardMembershipMessageHandler: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "openclawIdSignMembership"
    weak var owner: DashboardWindowController?
    private let url: URL
    private let sign: DashboardMembershipSigner

    init(url: URL, sign: @escaping DashboardMembershipSigner) {
        self.url = url
        self.sign = sign
    }

    func userContentController(
        _: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping @MainActor (Any?, String?) -> Void)
    {
        let origin = message.frameInfo.securityOrigin
        guard let owner, message.name == Self.name, message.world === WKContentWorld.page,
              message.webView === owner.webView, message.frameInfo.isMainFrame,
              origin.protocol == self.url.scheme, origin.host == self.url.host, origin.port == self.url.port,
              owner.currentURL == self.url, owner.isWindowOpen, !owner.webView.isLoading,
              owner.auth == .browserIdentity(gatewayUrl: DashboardManager.websocketURLString(for: self.url)),
              owner.canDeliverNativeCommands, owner.canDispatchNativeCommands,
              owner.documentHost.hasCurrentBrowserSession,
              ControlUIDocumentHost.isTrustedLinkSource(message.frameInfo.request.url, dashboardURL: self.url),
              let statement = message.body as? String, statement.utf8.count <= 1_048_576,
              let device = try? self.sign(Data(statement.utf8)),
              let result = try? JSONSerialization.jsonObject(with: device)
        else {
            replyHandler(nil, "Membership approval unavailable")
            return
        }
        replyHandler(result, nil)
    }
}
