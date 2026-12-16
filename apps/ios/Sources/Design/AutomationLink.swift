import Foundation
import OpenClawKit

/// Run and failure notices link to `<Control UI>/automations?job=<id>`.
/// A link to the connected Gateway's automations page opens the native detail instead of the Web UI.
enum AutomationLink {
    static func jobID(in url: URL, automationsPage: URL?) -> String? {
        guard let automationsPage,
              let link = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let page = URLComponents(url: automationsPage, resolvingAgainstBaseURL: false),
              ["http", "https"].contains(link.scheme?.lowercased() ?? ""),
              let host = link.host?.lowercased(), host == page.host?.lowercased(),
              port(link) == port(page),
              trimmed(link.path) == trimmed(page.path),
              let job = link.queryItems?.first(where: { $0.name == "job" })?.value?
                  .trimmingCharacters(in: .whitespacesAndNewlines), !job.isEmpty
        else { return nil }
        return job
    }

    @MainActor static func jobID(in url: URL, app: NodeAppModel) -> String? {
        self.jobID(in: url, automationsPage: AuthenticatedControlUI.pageURL(
            config: app.activeGatewayConnectConfig,
            path: DashboardRouteMap.cronJobsPagePath,
            queryItems: []))
    }

    private static func port(_ components: URLComponents) -> Int? {
        components.port ?? (components.scheme?.lowercased() == "http" ? 80 : 443)
    }

    private static func trimmed(_ path: String) -> Substring {
        path.hasSuffix("/") ? path.dropLast() : Substring(path)
    }
}

/// One automation opened from a link, presented with the same detail as Chat Info.
struct AutomationLinkTarget: Identifiable, Hashable {
    let id: String
    let gatewayID: String?
}
