import Foundation

public enum DashboardRouteMap {
    public static let settingsPath = "/settings"
    public static let appearanceSettingsPath = "/settings/appearance"
    public static let cronJobsPagePath = "/automations"
    public static let activityPagePath = "/activity"
    public static let workboardPagePath = "/workboard"
    public static let skillWorkshopPagePath = "/skills/workshop"
    public static let usagePagePath = "/usage"
    public static let sessionsPagePath = "/sessions"
    public static let systemsPagePath = "/systems"
    public static let devicesSettingsPath = "/settings/devices"
    public static let custodianPagePath = "/custodian"
    public static let custodianOnboardingSearch = "?onboarding=1"

    public static func isValidSameAppPath(_ path: String) -> Bool {
        guard path.hasPrefix("/"), !path.hasPrefix("//"),
              let components = URLComponents(string: path)
        else {
            return false
        }
        return components.scheme == nil &&
            components.host == nil &&
            components.query == nil &&
            components.fragment == nil
    }

    public static func isValidSameAppSearch(_ search: String) -> Bool {
        guard search.hasPrefix("?"), !search.contains("#") else { return false }
        return URLComponents(string: search, encodingInvalidCharacters: false)?.percentEncodedQuery != nil
    }

    public static func dashboardURL(
        byAppendingSameAppPath path: String,
        search: String? = nil,
        fragment: String? = nil,
        to baseURL: URL) -> URL?
    {
        guard self.isValidSameAppPath(path),
              var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        else {
            return nil
        }
        if let search {
            guard self.isValidSameAppSearch(search) else { return nil }
            components.percentEncodedQuery = String(search.dropFirst())
        }
        if let fragment {
            guard fragment.hasPrefix("#"),
                  let encoded = URLComponents(string: fragment, encodingInvalidCharacters: false)?.percentEncodedFragment
            else { return nil }
            components.percentEncodedFragment = encoded
        }
        let basePath = components.percentEncodedPath.hasSuffix("/")
            ? components.percentEncodedPath : components.percentEncodedPath + "/"
        guard let route = URLComponents(string: path) else { return nil }
        components.percentEncodedPath = basePath + route.percentEncodedPath.dropFirst()
        return components.url
    }
}
