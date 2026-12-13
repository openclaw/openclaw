import Foundation
import OpenClawProtocol
import XCTest
@testable import OpenClaw

final class ChatPluginRecommendationTests: XCTestCase {
    private func listing(
        installed: Bool,
        pluginID: String? = nil,
        official: Bool = true,
        imageURL: String? = nil,
        authorImageURL: String? = nil) throws -> ChatPluginListing
    {
        var catalog: [String: Any] = ["name": "GitHub", "official": official]
        catalog["imageUrl"] = imageURL
        var local: [String: Any] = ["installed": installed, "action": installed ? "manage" : "install"]
        local["pluginId"] = pluginID
        var detail: [String: Any] = ["packageName": "@openclaw/github"]
        if let authorImageURL { detail["author"] = ["imageUrl": authorImageURL] }
        let json: [String: Any] = ["plugin": ["id": "ch_github", "catalog": catalog, "local": local], "detail": detail]
        return try JSONDecoder().decode(ChatPluginListing.self, from: JSONSerialization.data(withJSONObject: json))
    }

    func testArtworkPrefersTheInstalledPluginIconThenTheListingLogo() throws {
        XCTAssertEqual(
            try self.listing(installed: true, pluginID: "github", imageURL: "https://clawhub.ai/github.png").artwork,
            .installed(pluginID: "github", catalogURL: "https://clawhub.ai/github.png"))
        XCTAssertEqual(
            try self.listing(
                installed: false,
                imageURL: "https://clawhub.ai/github.png",
                authorImageURL: "https://clawhub.ai/openclaw.png").artwork,
            .catalog("https://clawhub.ai/github.png"))
        XCTAssertEqual(
            try self.listing(installed: false, authorImageURL: "https://clawhub.ai/openclaw.png").artwork,
            .catalog("https://clawhub.ai/openclaw.png"))
        XCTAssertNil(try self.listing(installed: false).artwork)
    }

    func testOnlyUninstalledOfficialPluginsOfferInstall() throws {
        XCTAssertEqual(
            try self.listing(installed: false).installParams?["packageName"]?.value as? String,
            "@openclaw/github")
        XCTAssertNil(try self.listing(installed: false, official: false).installParams)
        XCTAssertNil(try self.listing(installed: true, pluginID: "github").installParams)
    }
}
