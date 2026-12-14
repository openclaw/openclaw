import Foundation
import OpenClawKit
import OpenClawProtocol
import XCTest
@testable import OpenClaw

final class ChatPluginRecommendationTests: XCTestCase {
    private func listing(
        installed: Bool,
        pluginID: String? = nil,
        official: Bool = true,
        imageURL: String? = nil,
        authorImageURL: String? = nil,
        version: String? = nil,
        install: [String: Any]? = nil) throws -> ChatPluginListing
    {
        var catalog: [String: Any] = ["name": "GitHub", "official": official]
        catalog["imageUrl"] = imageURL
        var local: [String: Any] = ["installed": installed, "action": installed ? "manage" : "install"]
        local["pluginId"] = pluginID
        local["install"] = install
        var detail: [String: Any] = ["packageName": "@openclaw/github"]
        if let version { detail["selectedRelease"] = ["version": version] }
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

    func testInstallPinsTheReleaseTheListingShowed() throws {
        let params = try XCTUnwrap(self.listing(installed: false, version: "1.2.0").installParams)
        XCTAssertEqual(params["packageName"]?.value as? String, "@openclaw/github")
        XCTAssertEqual(params["version"]?.value as? String, "1.2.0")
        XCTAssertNil(try self.listing(installed: false).installParams?["version"])
        let action = try XCTUnwrap(self.listing(
            installed: false,
            version: "1.2.0",
            install: ["source": "clawhub", "packageName": "@openclaw/github"]).installParams)
        XCTAssertEqual(action["version"]?.value as? String, "1.2.0")
        let official = try XCTUnwrap(self.listing(
            installed: false,
            version: "1.2.0",
            install: ["source": "official", "pluginId": "github"]).installParams)
        XCTAssertEqual(official["pluginId"]?.value as? String, "github")
        XCTAssertNil(official["version"])
    }

    func testGatewayReviewsGoToThePluginsListing() {
        func error(_ details: [String: AnyCodable]) -> GatewayResponseError {
            GatewayResponseError(method: "plugins.install", code: "INVALID_REQUEST", message: "x", details: details)
        }
        XCTAssertTrue(ChatPluginListing.needsGatewayReview(error([
            "installPolicyCode": AnyCodable("install_policy_warning_acknowledgement_required"),
        ])))
        XCTAssertTrue(ChatPluginListing.needsGatewayReview(error([
            "capabilityConsentCode": AnyCodable("PLUGIN_CAPABILITY_CONSENT_REQUIRED"),
        ])))
        XCTAssertFalse(ChatPluginListing.needsGatewayReview(error([:])))
        XCTAssertFalse(ChatPluginListing.needsGatewayReview(URLError(.timedOut)))
    }
}
