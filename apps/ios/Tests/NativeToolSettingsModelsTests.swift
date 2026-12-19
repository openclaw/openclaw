import Foundation
import OpenClawKit
import XCTest
@testable import OpenClaw

final class NativeToolSettingsModelsTests: XCTestCase {
    func testCatalogSearchSkipsBlankQueriesAndChecksEachNameOnceOtherwise() {
        let names = ["Notes", "Café", "Café au lait"]
        var reads = 0
        func name(_ item: String) -> String {
            reads += 1
            return item
        }
        for query in ["", "  \t\n"] {
            XCTAssertEqual(NativeToolSearch(query: query).filter(names, name: name), names)
            XCTAssertEqual(reads, 0)
        }
        XCTAssertEqual(NativeToolSearch(query: " missing ").filter(names, name: name), [])
        XCTAssertEqual(reads, names.count)
        reads = 0
        XCTAssertEqual(NativeToolSearch(query: " cafe ").filter(names, name: name), ["Café", "Café au lait"])
        XCTAssertEqual(reads, names.count)
    }

    func testPluginsGroupByStateWithAttentionFirst() throws {
        let plugins = try Self.plugins([
            ["id": "anthropic", "enabled": true, "state": "enabled", "runtime": ["state": "active"]],
            ["id": "alibaba", "enabled": true, "state": "enabled", "runtime": ["state": "unloaded"]],
            ["id": "a2a", "enabled": false, "state": "disabled"],
            ["id": "voice-call", "enabled": false, "state": "needs-setup"],
            ["id": "broken", "enabled": true, "state": "enabled", "runtime": ["state": "service-failed", "error": "x"]],
        ])
        let sections = NativeToolSection<NativeInstalledPlugin>.plugins(plugins)
        XCTAssertEqual(sections.map(\.id), ["attention", "enabled", "disabled"])
        XCTAssertEqual(sections[0].items.map(\.id), ["broken", "voice-call"])
        XCTAssertEqual(sections[1].items.map(\.id), ["anthropic", "alibaba"])
        XCTAssertEqual(NativeToolStatus.plugin(plugins[1]).label, "Enabled")
        XCTAssertEqual(NativeToolStatus.plugin(plugins[3]).tone, .warning)
        XCTAssertEqual(NativeToolStatus.plugin(plugins[4]).tone, .failure)
        XCTAssertEqual(NativeToolSection<NativeInstalledPlugin>.plugins(Array(plugins[0...1])).map(\.id), ["enabled"])
    }

    func testMCPArtworkRequiresOneEnabledOwnerFromTheGateway() throws {
        let plugins = try Self.plugins([
            ["id": "tasks", "enabled": true, "state": "enabled"],
            [
                "id": "owner",
                "enabled": true,
                "state": "enabled",
                "mcpAuth": [["serverName": "tracker"], ["serverName": "shared"]],
            ],
            ["id": "other", "enabled": true, "state": "enabled", "mcpAuth": [["serverName": "shared"]]],
            ["id": "disabled", "enabled": false, "state": "disabled", "mcpAuth": [["serverName": "old"]]],
        ])
        let inventory = NativeInstalledPluginsReport(plugins: plugins, mutationAllowed: false)
        XCTAssertEqual(inventory.mcpPluginID(for: "tracker"), "owner")
        XCTAssertNil(inventory.mcpPluginID(for: "shared"))
        XCTAssertNil(inventory.mcpPluginID(for: "old"))
        XCTAssertNil(inventory.mcpPluginID(for: "tasks"))
    }

    func testSkillsPutUnavailableLast() throws {
        let skills = try Self.skills([
            ("github", false, true, []),
            ("1password", false, false, ["op"]),
            ("notes", true, true, []),
        ])
        let sections = NativeToolSection<SkillStatus>.skills(skills)
        XCTAssertEqual(sections.map(\.id), ["available", "disabled", "unavailable"])
        XCTAssertEqual(sections.map { $0.items.map(\.name) }, [["github"], ["notes"], ["1password"]])
    }

    func testProvidesListsUserFacingCapabilities() throws {
        let json = """
        {"detail":{"providers":["openai"],"contracts":{"tools":["image_edit"],"usageProviders":["openai"],
        "speechProviders":["openai"],"imageGenerationProviders":["openai"]},"channels":["telegram"],
        "skills":[{"name":"openai-images"}],"mcpServers":[]}}
        """
        let detail = try JSONDecoder().decode(NativePluginCatalogDetail.self, from: Data(json.utf8))
        let rows = detail.capabilities(pluginID: "openai")
        XCTAssertEqual(rows.map(\.id), [
            "models",
            "tools",
            "channels",
            "speechProviders",
            "imageGenerationProviders",
            "skills",
        ])
        // The plugin's own ID says nothing new under its own name.
        XCTAssertTrue(rows[0].names.isEmpty)
        XCTAssertEqual(rows[1].names, ["image_edit"])
        XCTAssertEqual(rows[2].names, ["telegram"])
    }

    private static func plugins(_ rows: [[String: Any]]) throws -> [NativeInstalledPlugin] {
        let filled = rows.map { row in
            row.merging(["name": row["id"] ?? "", "installed": true]) { current, _ in current }
        }
        let data = try JSONSerialization.data(withJSONObject: filled)
        return try JSONDecoder().decode([NativeInstalledPlugin].self, from: data)
    }

    private static func skills(_ rows: [(String, Bool, Bool, [String])]) throws -> [SkillStatus] {
        let empty: [String: [String]] = ["bins": [], "anyBins": [], "env": [], "config": [], "os": []]
        let objects: [[String: Any]] = rows.map { name, disabled, eligible, bins in
            var missing = empty
            missing["bins"] = bins
            return [
                "name": name, "description": "", "source": "openclaw-bundled", "filePath": "", "baseDir": "",
                "skillKey": name, "always": false, "disabled": disabled, "eligible": eligible,
                "requirements": empty, "missing": missing, "configChecks": [], "install": [],
            ]
        }
        let data = try JSONSerialization.data(withJSONObject: objects)
        return try JSONDecoder().decode([SkillStatus].self, from: data)
    }
}
